using Earful.MongoDB;
using Earful.Testing;
using MongoDB.Driver;

namespace Earful.IntegrationTests;

/// <summary>
/// The events path end to end on a real database: reports submitted while the target is down, the
/// relay restarted (a deploy), then the target back. Every event arrives exactly once per publisher.
/// </summary>
public sealed class EventRestartTests : IAsyncLifetime
{
    private readonly IMongoDatabase _database = new MongoClient(Services.Mongo).GetDatabase(Services.Unique("feedback_events_"));

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task Delivers_every_event_exactly_once_per_publisher_across_a_relay_restart_while_the_target_was_down()
    {
        var hook = new RecordingPublisher("hook") { Down = true };
        var desk = new RecordingPublisher("desk", includeContactEmail: true) { Down = true };
        IEventPublisher[] publishers = [hook, desk];
        var raw = new MongoFeedbackStore(_database);
        await raw.EnsureIndexesAsync(Ct);
        var options = new EventOptions
        {
            Source = "https://shop.example",
            Interval = TimeSpan.FromMilliseconds(10),
            BackoffBase = TimeSpan.FromMilliseconds(10),
            BackoffMax = TimeSpan.FromMilliseconds(40),

            // Out of reach: how many attempts fit in the outage depends on the machine.
            MaxAttempts = 1_000,
        };
        var store = (ITriageStore)EventingStore.Wrap(raw, publishers, options);
        var service = new FeedbackService(store, [], new InlineDispatcher());

        // 1. The targets are down. 2. Reports arrive, and one is triaged.
        var ids = new List<Guid>();
        using (var relay = new EventRelay(store, publishers, options))
        {
            using var first = new EventRelayService(relay, options);
            await first.StartAsync(Ct);
            for (var i = 0; i < 5; i++)
            {
                var result = await service.SubmitAsync(new RawSubmission { Message = $"report {i}", ContactEmail = "me@example.com" }, cancellationToken: Ct);
                ids.Add(Assert.IsType<SubmitResult.Accepted>(result).Id);
            }

            await store.SetStatusAsync(ids[0], FeedbackStatus.Addressed, "fixed", Ct);

            // Wait until the outage has actually been met: every delivery tried and failed at least once.
            var reports = _database.GetCollection<global::MongoDB.Bson.BsonDocument>("feedback_reports");
            var untried = global::MongoDB.Bson.BsonDocument.Parse("{ outbox: { $elemMatch: { $or: [ { attempts: 0 }, { lastError: null } ] } } }");
            var outage = DateTime.UtcNow.AddSeconds(10);
            while (await reports.CountDocumentsAsync(untried, cancellationToken: Ct) > 0 && DateTime.UtcNow < outage)
                await Task.Delay(10, Ct);
            Assert.Empty(hook.Events);

            // 3. The relay stops ...
            await first.StopAsync(Ct);
        }

        // ... and a new one starts. 4. The targets come back.
        using var relay2 = new EventRelay(store, publishers, options);
        using var second = new EventRelayService(relay2, options);
        await second.StartAsync(Ct);
        hook.Down = false;
        desk.Down = false;
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while ((hook.Events.Count < 6 || desk.Events.Count < 6) && DateTime.UtcNow < deadline)
            await Task.Delay(20, Ct);
        await Task.Delay(100, Ct);
        await second.StopAsync(Ct);

        // 5. Exactly once per publisher, by id.
        var expected = ids.Select(id => ReportEvents.EventId(id, ReportEventTypes.Created, 1))
            .Append(ReportEvents.EventId(ids[0], ReportEventTypes.StatusChanged, 1))
            .Order(StringComparer.Ordinal)
            .ToList();
        Assert.Equal(expected, hook.Events.Select(e => e.Id).Order(StringComparer.Ordinal));
        Assert.Equal(expected, desk.Events.Select(e => e.Id).Order(StringComparer.Ordinal));
        Assert.Contains("\"contactEmail\":\"me@example.com\"", desk.Events.First(e => e.Type == ReportEventTypes.Created).Json, StringComparison.Ordinal);
        Assert.DoesNotContain("me@example.com", hook.Events.First(e => e.Type == ReportEventTypes.Created).Json, StringComparison.Ordinal);
        Assert.Equal(new OutboxStats(0, 0, null), await raw.GetOutboxStatsAsync("hook", Ct));
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync() => await _database.Client.DropDatabaseAsync(_database.DatabaseNamespace.DatabaseName);
}
