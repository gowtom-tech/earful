using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Driver;

namespace Earful.MongoDB;

/// <summary>Settings of <see cref="MongoFeedbackStore"/>.</summary>
public sealed class MongoFeedbackStoreOptions
{
    /// <summary>The collection. Default "feedback_reports", shared with the TypeScript adapter.</summary>
    public string CollectionName { get; set; } = "feedback_reports";
}

#pragma warning disable EARFUL001 // because: the store implements the experimental event outbox; its stable triage members are unchanged

/// <summary>
/// Reports as documents in one collection, in the same shape the TypeScript adapter writes, so both
/// languages can share it: <c>_id</c> is the id as a string, field names are camelCase, dates are
/// BSON dates. Uses nothing Cosmos DB's MongoDB API lacks (no transactions, plain indexes).
/// The documents are built by hand, so the host's own class-map conventions never change them.
/// It is also an event outbox (experimental): deliveries are embedded in the report's own document,
/// so a report or status change and its events are one atomic write.
/// </summary>
public sealed class MongoFeedbackStore : IOutboxStore
{
    private static readonly DateTime Epoch = DateTime.UnixEpoch;
    private static readonly ProjectionDefinition<BsonDocument> WithoutOutbox =
        Builders<BsonDocument>.Projection.Exclude("outbox").Exclude("statusChangeCount");

    private readonly IMongoCollection<BsonDocument> _collection;

    /// <summary>Creates the store over <paramref name="database"/>.</summary>
    public MongoFeedbackStore(IMongoDatabase database, MongoFeedbackStoreOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(database);
        _collection = database.GetCollection<BsonDocument>((options ?? new MongoFeedbackStoreOptions()).CollectionName);
    }

    /// <summary>The (status, createdAt desc) index triage listing uses. Idempotent.</summary>
    /// <remarks>Also the outbox's single-field indexes (Cosmos DB takes no compound index over arrays).</remarks>
    public Task EnsureIndexesAsync(CancellationToken cancellationToken = default) =>
        _collection.Indexes.CreateManyAsync(
            [
                new CreateIndexModel<BsonDocument>(
                    Builders<BsonDocument>.IndexKeys.Ascending("status").Descending("createdAt"),
                    new CreateIndexOptions { Name = "status_createdAt" }),
                new CreateIndexModel<BsonDocument>(Builders<BsonDocument>.IndexKeys.Ascending("outbox.nextAttemptAt"), new CreateIndexOptions { Name = "outbox_nextAttemptAt" }),
                new CreateIndexModel<BsonDocument>(Builders<BsonDocument>.IndexKeys.Ascending("outbox.state"), new CreateIndexOptions { Name = "outbox_state" }),
            ],
            cancellationToken);

    /// <inheritdoc />
    public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(report);
        return _collection.InsertOneAsync(ToDocument(report), cancellationToken: cancellationToken);
    }

    /// <inheritdoc />
    public async Task<IReadOnlyList<FeedbackReport>> ListAsync(string? status = null, int limit = 50, CancellationToken cancellationToken = default)
    {
        var filter = status is null ? Builders<BsonDocument>.Filter.Empty : Builders<BsonDocument>.Filter.Eq("status", status);
        var documents = await _collection.Find(filter).Project(WithoutOutbox).Sort(Builders<BsonDocument>.Sort.Descending("createdAt")).Limit(limit)
            .ToListAsync(cancellationToken).ConfigureAwait(false);
        return [.. documents.Select(FromDocument)];
    }

    /// <inheritdoc />
    public async Task<FeedbackReport?> FindAsync(string idOrPrefix, CancellationToken cancellationToken = default)
    {
        var prefix = ReportRef.ToIdPrefix(idOrPrefix);
        if (prefix is null)
            return null;
        var filter = Builders<BsonDocument>.Filter.Regex("_id", new BsonRegularExpression("^" + Regex.Escape(prefix)));
        var matches = await _collection.Find(filter).Project(WithoutOutbox).Limit(2).ToListAsync(cancellationToken).ConfigureAwait(false);
        return matches.Count == 1 ? FromDocument(matches[0]) : null;
    }

    /// <inheritdoc />
    public async Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default)
    {
        if (!FeedbackStatus.IsValid(status))
            throw new ArgumentOutOfRangeException(nameof(status), status, "new | in_progress | declined | addressed | dismissed");
        var update = Builders<BsonDocument>.Update
            .Set("status", status)
            .Set("resolution", resolution is null ? BsonNull.Value : (BsonValue)resolution)
            .Set("resolvedAt", FeedbackStatus.IsOpen(status) ? BsonNull.Value : (BsonValue)DateTime.UtcNow);
        var result = await _collection.UpdateOneAsync(Builders<BsonDocument>.Filter.Eq("_id", id.ToString("D")), update, cancellationToken: cancellationToken)
            .ConfigureAwait(false);
        return result.MatchedCount == 1;
    }

    /// <inheritdoc />
    public async Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(reporterId);
        var filter = Builders<BsonDocument>.Filter.Eq("reporterId", reporterId);
        var documents = await _collection.Find(filter).ToListAsync(cancellationToken).ConfigureAwait(false);
        var keys = documents.SelectMany(d => FromDocument(d).Files.Select(f => f.Key)).ToList();
        if (documents.Count == 0)
            return new AnonymizeResult(0, keys);
        var ids = documents.Select(d => d["_id"]).ToList();
        var byId = Builders<BsonDocument>.Filter.In("_id", ids);

        // Events first: once the reports forget their reporter, nothing finds these events by
        // reporter again, so a failure here must leave the reports as they were for a retry to find.
        await AnonymizeEventsAsync(documents, cancellationToken).ConfigureAwait(false);
        var update = Builders<BsonDocument>.Update
            .Set("reporterId", BsonNull.Value)
            .Set("contactEmail", BsonNull.Value)
            .Set("userAgent", BsonNull.Value)
            .Set("files", new BsonArray());
        await _collection.UpdateManyAsync(byId, update, cancellationToken: cancellationToken).ConfigureAwait(false);

        // Again, for events added between the two writes.
        var outboxes = await _collection.Find(byId).Project(Builders<BsonDocument>.Projection.Include("outbox")).ToListAsync(cancellationToken)
            .ConfigureAwait(false);
        await AnonymizeEventsAsync(outboxes, cancellationToken).ConfigureAwait(false);

        return new AnonymizeResult(documents.Count, keys);
    }

    /// <summary>
    /// Events still in the outbox lose the same fields. Each payload is set by position, so a relay
    /// marking a delivery at the same moment is not overwritten. Running it again is harmless.
    /// </summary>
    private async Task AnonymizeEventsAsync(IEnumerable<BsonDocument> documents, CancellationToken cancellationToken)
    {
        foreach (var document in documents)
        {
            if (!document.TryGetValue("outbox", out var outbox) || !outbox.IsBsonArray || outbox.AsBsonArray.Count == 0)
                continue;
            var set = new BsonDocument();
            for (var i = 0; i < outbox.AsBsonArray.Count; i++)
                set[$"outbox.{i}.payload"] = ReportEvents.Anonymize(outbox[i]["payload"].AsString);
            await _collection.UpdateOneAsync(new BsonDocument("_id", document["_id"]), new BsonDocument("$set", set), cancellationToken: cancellationToken)
                .ConfigureAwait(false);
        }
    }

    /// <inheritdoc />
    public Task SaveWithEventsAsync(FeedbackReport report, IReadOnlyList<OutboxEntry> entries, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(report);
        ArgumentNullException.ThrowIfNull(entries);
        var document = ToDocument(report);
        document["outbox"] = new BsonArray(entries.Select(ToDelivery));
        return _collection.InsertOneAsync(document, cancellationToken: cancellationToken);
    }

    /// <summary>
    /// Optimistic: reads the status and change count, then updates only if neither moved, so the
    /// previous status and the sequence are exact.
    /// </summary>
    public async Task<bool> SetStatusWithEventsAsync(
        Guid id, string status, string? resolution, Func<StatusChange, IReadOnlyList<OutboxEntry>> entries, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(entries);
        if (!FeedbackStatus.IsValid(status))
            throw new ArgumentOutOfRangeException(nameof(status), status, "new | in_progress | declined | addressed | dismissed");
        var key = id.ToString("D");
        for (var attempt = 0; attempt < 10; attempt++)
        {
            var current = await _collection.Find(new BsonDocument("_id", key))
                .Project(Builders<BsonDocument>.Projection.Include("status").Include("statusChangeCount"))
                .FirstOrDefaultAsync(cancellationToken).ConfigureAwait(false);
            if (current is null)
                return false;
            var previous = Text(current, "status") ?? FeedbackStatus.New;
            var count = current.TryGetValue("statusChangeCount", out var c) && c.IsNumeric ? c.ToInt32() : 0;
            var changedAt = DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            var written = entries(new StatusChange(id, previous, status, resolution, changedAt, count + 1));
            var set = new BsonDocument
            {
                ["status"] = status,
                ["resolution"] = Nullable(resolution),
                ["resolvedAt"] = FeedbackStatus.IsOpen(status) ? BsonNull.Value : changedAt.UtcDateTime,
            };
            var update = new BsonDocument("$set", set);
            if (written.Count > 0)
            {
                set["statusChangeCount"] = count + 1;
                update["$push"] = new BsonDocument("outbox", new BsonDocument("$each", new BsonArray(written.Select(ToDelivery))));
            }

            var filter = new BsonDocument
            {
                ["_id"] = key,
                ["status"] = previous,
                ["statusChangeCount"] = count == 0 ? BsonNull.Value : count,
            };
            var result = await _collection.UpdateOneAsync(filter, update, cancellationToken: cancellationToken).ConfigureAwait(false);
            if (result.MatchedCount == 1)
                return true;
        }

        throw new InvalidOperationException($"The status of report {id} kept changing underneath; try again.");
    }

    private static BsonDocument Due(string publisher, DateTime now, string prefix = "") => new()
    {
        [prefix + "publisher"] = publisher,
        [prefix + "state"] = "pending",
        [prefix + "nextAttemptAt"] = new BsonDocument("$lte", now),
        [prefix + "lockedUntil"] = new BsonDocument("$lte", now),
    };

    /// <summary>
    /// One conditional findOneAndUpdate per document, so two relays never lease the same delivery.
    /// Every due delivery in a document is leased together, so a claim can return a little more
    /// than <paramref name="limit"/>.
    /// </summary>
    public async Task<IReadOnlyList<ClaimedDelivery>> ClaimPendingAsync(
        string publisher, int limit, DateTimeOffset now, TimeSpan lease, CancellationToken cancellationToken = default)
    {
        var at = now.UtcDateTime;
        var lockedUntil = (now + lease).UtcDateTime;
        var claimed = new List<ClaimedDelivery>();
        while (claimed.Count < limit)
        {
            var token = Guid.NewGuid().ToString("N");
            var update = new BsonDocument
            {
                ["$set"] = new BsonDocument { ["outbox.$[d].lockedUntil"] = lockedUntil, ["outbox.$[d].lease"] = token },
                ["$inc"] = new BsonDocument("outbox.$[d].attempts", 1),
            };
            var options = new FindOneAndUpdateOptions<BsonDocument>
            {
                ArrayFilters = [new BsonDocumentArrayFilterDefinition<BsonDocument>(Due(publisher, at, "d."))],
                Sort = new BsonDocument("outbox.nextAttemptAt", 1),
                Projection = new BsonDocument("outbox", 1),
                ReturnDocument = ReturnDocument.After,
            };
            var document = await _collection.FindOneAndUpdateAsync<BsonDocument>(
                new BsonDocument("outbox", new BsonDocument("$elemMatch", Due(publisher, at))), update, options, cancellationToken).ConfigureAwait(false);
            if (document is null)
                break;
            var reportId = Guid.Parse(document["_id"].AsString);
            foreach (var d in document["outbox"].AsBsonArray.Select(v => v.AsBsonDocument))
            {
                if (!d.TryGetValue("lease", out var l) || !l.IsString || l.AsString != token)
                    continue;
                claimed.Add(new ClaimedDelivery(
                    new OutboxEntry(d["eventId"].AsString, d["publisher"].AsString, d["type"].AsString, reportId, d["payload"].AsString,
                        new DateTimeOffset(d["createdAt"].ToUniversalTime(), TimeSpan.Zero)),
                    d["attempts"].ToInt32(),
                    token));
            }
        }

        return claimed;
    }

    /// <summary>Updates the delivery only while it is pending under <paramref name="lease"/>.</summary>
    private async Task<bool> MarkAsync(string eventId, string publisher, string lease, BsonDocument set, CancellationToken cancellationToken, BsonDocument? inc = null)
    {
        var match = new BsonDocument { ["eventId"] = eventId, ["publisher"] = publisher, ["state"] = "pending", ["lease"] = lease };
        var filter = new BsonDocument { ["_id"] = eventId[..eventId.IndexOf(':', StringComparison.Ordinal)], ["outbox"] = new BsonDocument("$elemMatch", match) };
        set["lockedUntil"] = Epoch;
        set["lease"] = BsonNull.Value;
        var update = new BsonDocument("$set", new BsonDocument(set.Select(e => new BsonElement("outbox.$." + e.Name, e.Value))));
        if (inc is not null)
            update["$inc"] = new BsonDocument(inc.Select(e => new BsonElement("outbox.$." + e.Name, e.Value)));
        var result = await _collection.UpdateOneAsync(filter, update, cancellationToken: cancellationToken).ConfigureAwait(false);
        return result.MatchedCount == 1;
    }

    /// <inheritdoc />
    public Task<bool> MarkDeliveredAsync(string eventId, string publisher, string lease, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        MarkAsync(eventId, publisher, lease, new BsonDocument
        {
            ["state"] = "delivered",
            ["deliveredAt"] = at.UtcDateTime,
            ["nextAttemptAt"] = BsonNull.Value,
            ["lastError"] = BsonNull.Value,
        }, cancellationToken);

    /// <inheritdoc />
    public Task<bool> MarkFailedAsync(
        string eventId, string publisher, string lease, string lastError, DateTimeOffset nextAttemptAt, CancellationToken cancellationToken = default) =>
        MarkAsync(eventId, publisher, lease, new BsonDocument
        {
            ["nextAttemptAt"] = nextAttemptAt.UtcDateTime,
            ["lastError"] = lastError,
        }, cancellationToken);

    /// <inheritdoc />
    public Task<bool> MarkDeadAsync(string eventId, string publisher, string lease, string lastError, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        MarkAsync(eventId, publisher, lease, new BsonDocument
        {
            ["state"] = "dead",
            ["deadAt"] = at.UtcDateTime,
            ["nextAttemptAt"] = BsonNull.Value,
            ["lastError"] = lastError,
        }, cancellationToken);

    /// <inheritdoc />
    public Task<bool> ReleaseAsync(string eventId, string publisher, string lease, CancellationToken cancellationToken = default) =>
        MarkAsync(eventId, publisher, lease, [], cancellationToken, inc: new BsonDocument("attempts", -1));

    /// <inheritdoc />
    public async Task<int> RedriveAsync(RedriveFilter filter, DateTimeOffset now, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(filter);
        var match = new BsonDocument("state", "dead");
        if (filter.Publisher is not null)
            match["publisher"] = filter.Publisher;
        if (filter.EventId is not null)
            match["eventId"] = filter.EventId;
        var query = new BsonDocument("outbox", new BsonDocument("$elemMatch", match));
        if (filter.EventId is not null)
            query["_id"] = filter.EventId[..filter.EventId.IndexOf(':', StringComparison.Ordinal)];
        var documents = await _collection.Find(query).Project(new BsonDocument("outbox", 1)).ToListAsync(cancellationToken).ConfigureAwait(false);
        var count = documents.Sum(d => d["outbox"].AsBsonArray.Count(e => match.All(m => e.AsBsonDocument.TryGetValue(m.Name, out var v) && v == m.Value)));
        if (count == 0)
            return 0;
        var update = new BsonDocument("$set", new BsonDocument
        {
            ["outbox.$[d].state"] = "pending",
            ["outbox.$[d].attempts"] = 0,
            ["outbox.$[d].nextAttemptAt"] = now.UtcDateTime,
            ["outbox.$[d].lockedUntil"] = Epoch,
            ["outbox.$[d].deadAt"] = BsonNull.Value,
        });
        var arrayFilter = new BsonDocument(match.Select(m => new BsonElement("d." + m.Name, m.Value)));
        await _collection.UpdateManyAsync(
            Builders<BsonDocument>.Filter.In("_id", documents.Select(d => d["_id"])),
            update,
            new UpdateOptions { ArrayFilters = [new BsonDocumentArrayFilterDefinition<BsonDocument>(arrayFilter)] },
            cancellationToken).ConfigureAwait(false);
        return count;
    }

    /// <inheritdoc />
    public async Task<int> PurgeDeliveredAsync(DateTimeOffset before, CancellationToken cancellationToken = default)
    {
        var cutoff = before.UtcDateTime;
        var match = new BsonDocument { ["state"] = "delivered", ["deliveredAt"] = new BsonDocument("$lt", cutoff) };
        var filter = new BsonDocument("outbox", new BsonDocument("$elemMatch", match));
        var update = new BsonDocument("$pull", new BsonDocument("outbox", match));
        var options = new FindOneAndUpdateOptions<BsonDocument> { Projection = new BsonDocument("outbox", 1), ReturnDocument = ReturnDocument.Before };
        // One document at a time, so the count is exactly what this call removed (Cosmos DB has no
        // aggregation that would say so for an updateMany).
        var total = 0;
        while (await _collection.FindOneAndUpdateAsync<BsonDocument>(filter, update, options, cancellationToken).ConfigureAwait(false) is { } document)
            total += document["outbox"].AsBsonArray.Count(e =>
                e["state"] == "delivered" && e.AsBsonDocument.TryGetValue("deliveredAt", out var at) && at.IsValidDateTime && at.ToUniversalTime() < cutoff);
        return total;
    }

    /// <inheritdoc />
    public async Task<OutboxStats> GetOutboxStatsAsync(string publisher, CancellationToken cancellationToken = default)
    {
        var waiting = new BsonDocument("$in", new BsonArray { "pending", "dead" });
        BsonDocument[] pipeline =
        [
            new("$match", new BsonDocument("outbox.state", waiting)),
            new("$unwind", "$outbox"),
            new("$match", new BsonDocument { ["outbox.publisher"] = publisher, ["outbox.state"] = waiting }),
            new("$group", new BsonDocument
            {
                ["_id"] = "$outbox.state",
                ["n"] = new BsonDocument("$sum", 1),
                ["oldest"] = new BsonDocument("$min", "$outbox.createdAt"),
            }),
        ];
        var groups = await _collection.Aggregate<BsonDocument>(pipeline, cancellationToken: cancellationToken).ToListAsync(cancellationToken).ConfigureAwait(false);
        var pending = groups.FirstOrDefault(g => g["_id"] == "pending");
        var dead = groups.FirstOrDefault(g => g["_id"] == "dead");
        return new OutboxStats(
            pending?["n"].ToInt64() ?? 0,
            dead?["n"].ToInt64() ?? 0,
            pending is not null && pending["oldest"].IsValidDateTime ? new DateTimeOffset(pending["oldest"].ToUniversalTime(), TimeSpan.Zero) : null);
    }

    internal static BsonDocument ToDelivery(OutboxEntry e) => new()
    {
        ["eventId"] = e.EventId,
        ["publisher"] = e.Publisher,
        ["type"] = e.Type,
        ["payload"] = e.Payload,
        ["state"] = "pending",
        ["attempts"] = 0,
        ["nextAttemptAt"] = e.CreatedAt.UtcDateTime,
        ["lockedUntil"] = Epoch,
        ["lease"] = BsonNull.Value,
        ["createdAt"] = e.CreatedAt.UtcDateTime,
        ["deliveredAt"] = BsonNull.Value,
        ["deadAt"] = BsonNull.Value,
        ["lastError"] = BsonNull.Value,
    };

    private static BsonValue Nullable(string? value) => value is null ? BsonNull.Value : value;

    internal static BsonDocument ToDocument(FeedbackReport r) => new()
    {
        ["_id"] = r.Id.ToString("D"),
        ["category"] = r.Category,
        ["message"] = r.Message,
        ["contactEmail"] = Nullable(r.ContactEmail),
        ["page"] = Nullable(r.Page),
        ["reporterId"] = Nullable(r.ReporterId),
        ["userAgent"] = Nullable(r.UserAgent),
        ["files"] = new BsonArray(r.Files.Select(f => new BsonDocument { ["key"] = f.Key, ["contentType"] = f.ContentType, ["size"] = f.Size })),
        ["status"] = r.Status,
        ["createdAt"] = r.CreatedAt.UtcDateTime,
        ["resolvedAt"] = r.ResolvedAt is { } at ? at.UtcDateTime : BsonNull.Value,
        ["resolution"] = Nullable(r.Resolution),
    };

    private static string? Text(BsonDocument d, string name) => d.TryGetValue(name, out var v) && v.IsString ? v.AsString : null;

    internal static FeedbackReport FromDocument(BsonDocument d) => new()
    {
        Id = Guid.Parse(d["_id"].AsString),
        Category = Text(d, "category") ?? "other",
        Message = Text(d, "message") ?? "",
        ContactEmail = Text(d, "contactEmail"),
        Page = Text(d, "page"),
        ReporterId = Text(d, "reporterId"),
        UserAgent = Text(d, "userAgent"),
        Files = d.TryGetValue("files", out var files) && files.IsBsonArray
            ? [.. files.AsBsonArray.Select(f => f.AsBsonDocument).Select(f => new StoredFile(f["key"].AsString, f["contentType"].AsString, f["size"].ToInt64()))]
            : [],
        Status = Text(d, "status") ?? FeedbackStatus.New,
        CreatedAt = new DateTimeOffset(d["createdAt"].ToUniversalTime(), TimeSpan.Zero),
        ResolvedAt = d.TryGetValue("resolvedAt", out var resolved) && resolved.IsValidDateTime
            ? new DateTimeOffset(resolved.ToUniversalTime(), TimeSpan.Zero)
            : null,
        Resolution = Text(d, "resolution"),
    };
}

#pragma warning restore EARFUL001

/// <summary>
/// Creates the triage index at startup. Best effort: writes do not need it, so any failure, including
/// a store that cannot even be built because the host has no database configured (the build-time
/// OpenAPI generator starts the host like that), is logged and the host starts anyway. The store is
/// resolved here, inside the try, never when the hosted service is constructed.
/// </summary>
internal sealed class MongoFeedbackIndexInitializer(Func<MongoFeedbackStore> store, ILogger<MongoFeedbackIndexInitializer>? logger = null) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        try
        {
            await store().EnsureIndexesAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            ((ILogger?)logger ?? NullLogger.Instance).LogWarning(ex, "Could not create the feedback index; reports still save, triage listing will scan");
        }
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
