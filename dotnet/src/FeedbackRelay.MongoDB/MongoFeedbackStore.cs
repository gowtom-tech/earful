using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using MongoDB.Bson;
using MongoDB.Driver;

namespace FeedbackRelay.MongoDB;

/// <summary>Settings of <see cref="MongoFeedbackStore"/>.</summary>
public sealed class MongoFeedbackStoreOptions
{
    /// <summary>The collection. Default "feedback_reports", shared with the TypeScript adapter.</summary>
    public string CollectionName { get; set; } = "feedback_reports";
}

/// <summary>
/// Reports as documents in one collection, in the same shape the TypeScript adapter writes, so both
/// languages can share it: <c>_id</c> is the id as a string, field names are camelCase, dates are
/// BSON dates. Uses nothing Cosmos DB's MongoDB API lacks (no transactions, a plain compound index).
/// The documents are built by hand, so the host's own class-map conventions never change them.
/// </summary>
public sealed class MongoFeedbackStore : ITriageStore
{
    private readonly IMongoCollection<BsonDocument> _collection;

    /// <summary>Creates the store over <paramref name="database"/>.</summary>
    public MongoFeedbackStore(IMongoDatabase database, MongoFeedbackStoreOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(database);
        _collection = database.GetCollection<BsonDocument>((options ?? new MongoFeedbackStoreOptions()).CollectionName);
    }

    /// <summary>The (status, createdAt desc) index triage listing uses. Idempotent.</summary>
    public Task EnsureIndexesAsync(CancellationToken cancellationToken = default) =>
        _collection.Indexes.CreateOneAsync(
            new CreateIndexModel<BsonDocument>(
                Builders<BsonDocument>.IndexKeys.Ascending("status").Descending("createdAt"),
                new CreateIndexOptions { Name = "status_createdAt" }),
            cancellationToken: cancellationToken);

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
        var documents = await _collection.Find(filter).Sort(Builders<BsonDocument>.Sort.Descending("createdAt")).Limit(limit)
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
        var matches = await _collection.Find(filter).Limit(2).ToListAsync(cancellationToken).ConfigureAwait(false);
        return matches.Count == 1 ? FromDocument(matches[0]) : null;
    }

    /// <inheritdoc />
    public async Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default)
    {
        if (!FeedbackStatus.IsValid(status))
            throw new ArgumentOutOfRangeException(nameof(status), status, "new | addressed | dismissed");
        var update = Builders<BsonDocument>.Update
            .Set("status", status)
            .Set("resolution", resolution is null ? BsonNull.Value : (BsonValue)resolution)
            .Set("resolvedAt", status == FeedbackStatus.New ? BsonNull.Value : (BsonValue)DateTime.UtcNow);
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
        var update = Builders<BsonDocument>.Update
            .Set("reporterId", BsonNull.Value)
            .Set("contactEmail", BsonNull.Value)
            .Set("userAgent", BsonNull.Value)
            .Set("files", new BsonArray());
        await _collection.UpdateManyAsync(Builders<BsonDocument>.Filter.In("_id", ids), update, cancellationToken: cancellationToken).ConfigureAwait(false);
        return new AnonymizeResult(documents.Count, keys);
    }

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

/// <summary>Creates the triage index at startup. A failure is logged, not fatal: writes do not need it.</summary>
internal sealed class MongoFeedbackIndexInitializer(MongoFeedbackStore store, ILogger<MongoFeedbackIndexInitializer>? logger = null) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        try
        {
            await store.EnsureIndexesAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is MongoException or TimeoutException)
        {
            ((ILogger?)logger ?? NullLogger.Instance).LogWarning(ex, "Could not create the feedback index; reports still save, triage listing will scan");
        }
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}

/// <summary>Registers the MongoDB store.</summary>
public static class MongoFeedbackRelayBuilderExtensions
{
    /// <summary>Stores reports in MongoDB or Cosmos DB for MongoDB, in <paramref name="database"/>'s database.</summary>
    public static FeedbackRelayBuilder AddMongoFeedbackStore(
        this FeedbackRelayBuilder builder, Func<IServiceProvider, IMongoDatabase> database, Action<MongoFeedbackStoreOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(database);
        var options = new MongoFeedbackStoreOptions();
        configure?.Invoke(options);
        builder.AddStore(sp => new MongoFeedbackStore(database(sp), options));
        builder.Services.AddHostedService(sp => new MongoFeedbackIndexInitializer(
            sp.GetRequiredService<MongoFeedbackStore>(), sp.GetService<ILogger<MongoFeedbackIndexInitializer>>()));
        return builder;
    }
}
