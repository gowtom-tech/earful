using System.Collections.Concurrent;
using Earful.Sqlite;

namespace Earful.Tests;

/// <summary>The shared outbox suite on SQLite.</summary>
public sealed class SqliteOutboxStoreTests : OutboxStoreTests, IAsyncLifetime
{
    private readonly List<SqliteTestDb> _dbs = [];

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    protected override async Task<IOutboxStore> CreateStoreAsync()
    {
        var db = new SqliteTestDb();
        _dbs.Add(db);
        var store = new SqliteFeedbackStore(db.ConnectionString);
        await store.EnsureSchemaAsync(Ct);
        return store;
    }

    [Fact]
    public async Task Lets_two_relays_race_on_one_database_without_sending_an_event_twice_within_its_lease()
    {
        var store = await CreateStoreAsync();
        var publisher = new SlowRecordingPublisher("race");
        var options = new EventOptions { Source = "https://shop.example", BatchSize = 5, Interval = TimeSpan.FromMilliseconds(5) };
        var eventing = (ITriageStore)EventingStore.Wrap(store, [publisher], options);
        var ids = new List<string>();
        for (var i = 0; i < 20; i++)
        {
            var r = NewReport();
            await eventing.SaveAsync(r, Ct);
            ids.Add(ReportEvents.EventId(r.Id, ReportEventTypes.Created, 1));
        }

        using var relayA = new EventRelay(store, [publisher], options);
        using var relayB = new EventRelay(store, [publisher], options);
        using var a = new EventRelayService(relayA, options);
        using var b = new EventRelayService(relayB, options);
        await a.StartAsync(Ct);
        await b.StartAsync(Ct);

        var deadline = DateTime.UtcNow.AddSeconds(10);
        while ((await store.GetOutboxStatsAsync("race", Ct)).Pending > 0 && DateTime.UtcNow < deadline)
            await Task.Delay(20, Ct);

        await Task.WhenAll(a.StopAsync(Ct), b.StopAsync(Ct));
        Assert.Equal(ids.Order(StringComparer.Ordinal), publisher.Sent.Order(StringComparer.Ordinal));
    }

    private sealed class SlowRecordingPublisher(string name) : IEventPublisher
    {
        public ConcurrentQueue<string> Sent { get; } = new();

        public string Name => name;

        public async Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
        {
            Sent.Enqueue(outboxEvent.Id);
            await Task.Delay(5, cancellationToken);
        }
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync()
    {
        foreach (var db in _dbs)
            await db.DisposeAsync();
    }
}
