using Earful.MongoDB;
using Earful.Tests;
using MongoDB.Bson;
using MongoDB.Driver;

namespace Earful.IntegrationTests;

/// <summary>The outbox on MongoDB 8 and on 4.2, the wire version Azure Cosmos DB for MongoDB speaks.</summary>
public abstract class MongoOutboxStoreTests(string url) : OutboxStoreTests, IAsyncLifetime
{
    private readonly IMongoDatabase _database = new MongoClient(url).GetDatabase(Services.Unique("feedback_test_"));

    protected override async Task<IOutboxStore> CreateStoreAsync()
    {
        var store = new MongoFeedbackStore(_database, new MongoFeedbackStoreOptions { CollectionName = Services.Unique("reports_") });
        await store.EnsureIndexesAsync(TestContext.Current.CancellationToken);
        return store;
    }

    [Fact]
    public async Task Embeds_deliveries_in_the_shape_the_TypeScript_store_writes()
    {
        var name = Services.Unique("reports_");
        var store = new MongoFeedbackStore(_database, new MongoFeedbackStoreOptions { CollectionName = name });
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "hook")], TestContext.Current.CancellationToken);
        var raw = await _database.GetCollection<BsonDocument>(name).Find(new BsonDocument("_id", r.Id.ToString())).FirstAsync(TestContext.Current.CancellationToken);
        Assert.Equal(
            ["eventId", "publisher", "type", "payload", "state", "attempts", "nextAttemptAt", "lockedUntil", "lease", "createdAt", "deliveredAt", "deadAt", "lastError"],
            raw["outbox"][0].AsBsonDocument.Names);
        Assert.Equal(r.Id, (await store.FindAsync(r.Id.ToString(), TestContext.Current.CancellationToken))?.Id);
    }

    [Fact]
    public async Task Still_removes_the_reporter_from_their_waiting_events_when_anonymizing_is_retried_after_a_failure()
    {
        var ct = TestContext.Current.CancellationToken;
        var name = Services.Unique("reports_");
        var store = new MongoFeedbackStore(_database, new MongoFeedbackStoreOptions { CollectionName = name });
        var reporterId = $"user-{Guid.NewGuid()}";
        var r = NewReport(reporterId);
        await store.SaveWithEventsAsync(r, [Entry(r, "hook", payload: ReportEvents.Created(r, "https://shop.example", includeContactEmail: true))], ct);

        // For the first attempt, the server refuses any write that leaves a scrubbed event behind.
        var refuseScrubbed = new BsonDocument("outbox.payload", new BsonDocument("$not", new BsonRegularExpression("\"reporterId\":null")));
        await _database.RunCommandAsync<BsonDocument>(new BsonDocument { { "collMod", name }, { "validator", refuseScrubbed } }, cancellationToken: ct);
        await Assert.ThrowsAnyAsync<Exception>(() => store.AnonymizeReporterAsync(reporterId, ct));
        await _database.RunCommandAsync<BsonDocument>(new BsonDocument { { "collMod", name }, { "validator", new BsonDocument() } }, cancellationToken: ct);

        Assert.Equal(1, (await store.AnonymizeReporterAsync(reporterId, ct)).Reports);
        var claimed = Assert.Single(await store.ClaimPendingAsync("hook", 1, DateTimeOffset.UtcNow.AddSeconds(1), TimeSpan.FromMinutes(1), ct));
        var data = BsonDocument.Parse(claimed.Entry.Payload)["data"].AsBsonDocument;
        Assert.True(data["reporterId"].IsBsonNull);
        Assert.True(data["contactEmail"].IsBsonNull);
    }

    [Fact]
    public async Task Numbers_status_changes_correctly_when_several_land_at_once()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [], TestContext.Current.CancellationToken);
        await Task.WhenAll(
            store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.Addressed, "a", c => [Entry(r, "x", statusSequence: c.Sequence)], TestContext.Current.CancellationToken),
            store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.Dismissed, "b", c => [Entry(r, "x", statusSequence: c.Sequence)], TestContext.Current.CancellationToken),
            store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.New, null, c => [Entry(r, "x", statusSequence: c.Sequence)], TestContext.Current.CancellationToken));
        var claimed = await store.ClaimPendingAsync("x", 10, DateTimeOffset.UtcNow.AddDays(1), TimeSpan.FromMinutes(1), TestContext.Current.CancellationToken);
        Assert.Equal(["1", "2", "3"], claimed.Select(d => d.Entry.EventId.Split(':')[^1]).Order(StringComparer.Ordinal));
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync()
    {
        await _database.Client.DropDatabaseAsync(_database.DatabaseNamespace.DatabaseName);
        GC.SuppressFinalize(this);
    }
}

public sealed class Mongo8OutboxStoreTests() : MongoOutboxStoreTests(Services.Mongo);

public sealed class Mongo42OutboxStoreTests() : MongoOutboxStoreTests(Services.Mongo42);
