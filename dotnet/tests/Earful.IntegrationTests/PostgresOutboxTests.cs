using Earful.PostgreSql;
using Earful.Testing;
using Earful.Tests;
using Npgsql;

namespace Earful.IntegrationTests;

/// <summary>The shared outbox suite on PostgreSQL.</summary>
public sealed class PostgresOutboxStoreTests : OutboxStoreTests, IAsyncLifetime
{
    private readonly NpgsqlDataSource _dataSource = NpgsqlDataSource.Create(Services.Postgres);
    private readonly List<string> _tables = [];

    protected override async Task<IOutboxStore> CreateStoreAsync()
    {
        var table = Services.Unique("ev_reports_");
        _tables.Add(table);
        var store = new PostgresFeedbackStore(_dataSource, new PostgresFeedbackStoreOptions { TableName = table });
        await store.EnsureSchemaAsync(TestContext.Current.CancellationToken);
        return store;
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync()
    {
        foreach (var table in _tables)
        {
            await using var drop = _dataSource.CreateCommand($"DROP TABLE IF EXISTS {table}_outbox, {table}");
            await drop.ExecuteNonQueryAsync();
        }

        await _dataSource.DisposeAsync();
    }
}

/// <summary>
/// The PostgreSQL outbox beyond the shared suite, as packages/postgres/test/events.integration.test.ts
/// checks it in TypeScript: atomicity, upgrading a table, exact payload bytes, the shared schema,
/// relays racing on one table, and the restart test.
/// </summary>
public sealed class PostgresEventTests : IAsyncLifetime
{
    private readonly NpgsqlDataSource _dataSource = NpgsqlDataSource.Create(Services.Postgres);
    private readonly List<string> _tables = [];

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private async Task<(PostgresFeedbackStore Store, string Table)> Fresh()
    {
        var table = Services.Unique("ev_reports_");
        _tables.Add(table);
        var store = new PostgresFeedbackStore(_dataSource, new PostgresFeedbackStoreOptions { TableName = table });
        await store.EnsureSchemaAsync(Ct);
        return (store, table);
    }

    private static OutboxEntry Entry(FeedbackReport r, string publisher, string? payload = null, int? statusSequence = null)
    {
        var type = statusSequence is null ? ReportEventTypes.Created : ReportEventTypes.StatusChanged;
        return new OutboxEntry(ReportEvents.EventId(r.Id, type, statusSequence ?? 1), publisher, type, r.Id, payload ?? "{}", DateTimeOffset.UtcNow);
    }

    private async Task<long> Scalar(string sql)
    {
        await using var command = _dataSource.CreateCommand(sql);
        return Convert.ToInt64(await command.ExecuteScalarAsync(Ct), System.Globalization.CultureInfo.InvariantCulture);
    }

    private static async Task Until(Func<Task<bool>> done)
    {
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (!await done() && DateTime.UtcNow < deadline)
            await Task.Delay(20, Ct);
    }

    [Fact]
    public async Task Rolls_the_report_back_when_its_outbox_rows_cannot_be_written()
    {
        var (store, _) = await Fresh();
        var r = Services.Report();
        // The same (event, publisher) twice breaks the outbox's primary key, inside the one statement.
        await Assert.ThrowsAnyAsync<Exception>(() => store.SaveWithEventsAsync(r, [Entry(r, "hook"), Entry(r, "hook")], Ct));
        Assert.Null(await store.FindAsync(r.Id.ToString(), Ct));
        Assert.Empty(await store.ClaimPendingAsync("hook", 10, DateTimeOffset.UtcNow, TimeSpan.FromMinutes(1), Ct));
    }

    [Fact]
    public async Task Leaves_the_status_unchanged_when_its_outbox_rows_cannot_be_written()
    {
        var (store, _) = await Fresh();
        var r = Services.Report();
        await store.SaveAsync(r, Ct);
        await Assert.ThrowsAnyAsync<Exception>(() => store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.Addressed, "x",
            c => [Entry(r, "hook", statusSequence: c.Sequence), Entry(r, "hook", statusSequence: c.Sequence)], Ct));
        var found = await store.FindAsync(r.Id.ToString(), Ct);
        Assert.Equal((FeedbackStatus.New, null), (found!.Status, found.Resolution));
    }

    [Fact]
    public async Task Still_removes_the_reporter_from_their_waiting_events_when_anonymizing_is_retried_after_a_failure()
    {
        var (store, table) = await Fresh();
        var reporterId = $"user-{Guid.NewGuid()}";
        var r = Services.Report(reporterId);
        await store.SaveWithEventsAsync(r, [Entry(r, "hook", ReportEvents.Created(r, "https://shop.example", includeContactEmail: true))], Ct);

        // The outbox refuses the scrub on the first attempt.
        await Scalar($"""
            CREATE FUNCTION {table}_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
            CREATE TRIGGER refuse BEFORE UPDATE ON {table}_outbox FOR EACH ROW EXECUTE FUNCTION {table}_refuse();
            SELECT 0
            """);
        var refused = await Assert.ThrowsAnyAsync<PostgresException>(() => store.AnonymizeReporterAsync(reporterId, Ct));
        Assert.Contains("refused", refused.MessageText, StringComparison.Ordinal);
        await Scalar($"DROP TRIGGER refuse ON {table}_outbox; DROP FUNCTION {table}_refuse(); SELECT 0");

        Assert.Equal(1, (await store.AnonymizeReporterAsync(reporterId, Ct)).Reports);
        var claimed = Assert.Single(await store.ClaimPendingAsync("hook", 1, DateTimeOffset.UtcNow.AddSeconds(1), TimeSpan.FromMinutes(1), Ct));
        var data = System.Text.Json.JsonDocument.Parse(claimed.Entry.Payload).RootElement.GetProperty("data");
        Assert.Equal(System.Text.Json.JsonValueKind.Null, data.GetProperty("reporterId").ValueKind);
        Assert.Equal(System.Text.Json.JsonValueKind.Null, data.GetProperty("contactEmail").ValueKind);
    }

    [Fact]
    public async Task Keeps_SetStatus_and_AnonymizeReporter_working_on_a_table_from_before_events_migration_not_run()
    {
        var table = Services.Unique("ev_unmigrated_");
        _tables.Add(table);
        await Scalar($"""
            CREATE TABLE {table} (
              id uuid PRIMARY KEY, category text NOT NULL, message text NOT NULL, contact_email text, page text, reporter_id text,
              user_agent text, files jsonb NOT NULL DEFAULT '[]'::jsonb, status text NOT NULL DEFAULT 'new',
              created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz, resolution text);
            SELECT 0
            """);
        var store = new PostgresFeedbackStore(_dataSource, new PostgresFeedbackStoreOptions { TableName = table });
        var r = Services.Report("leaving");
        await store.SaveAsync(r, Ct);
        Assert.True(await store.SetStatusAsync(r.Id, FeedbackStatus.Addressed, "fixed", Ct));
        var found = await store.FindAsync(r.Id.ToString(), Ct);
        Assert.Equal((FeedbackStatus.Addressed, "fixed"), (found!.Status, found.Resolution));
        Assert.Equal(1, (await store.AnonymizeReporterAsync("leaving", Ct)).Reports);
        Assert.Null((await store.FindAsync(r.Id.ToString(), Ct))!.ReporterId);
    }

    [Fact]
    public async Task Upgrades_a_table_made_before_events_existed()
    {
        var table = Services.Unique("ev_old_");
        _tables.Add(table);
        await using (var create = _dataSource.CreateCommand($"""
            CREATE TABLE {table} (
              id uuid PRIMARY KEY, category text NOT NULL, message text NOT NULL, contact_email text, page text, reporter_id text,
              user_agent text, files jsonb NOT NULL DEFAULT '[]'::jsonb, status text NOT NULL DEFAULT 'new',
              created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz, resolution text)
            """))
        {
            await create.ExecuteNonQueryAsync(Ct);
        }

        var old = Guid.NewGuid();
        await using (var insert = _dataSource.CreateCommand($"INSERT INTO {table} (id, category, message) VALUES ('{old}', 'bug', 'from before')"))
            await insert.ExecuteNonQueryAsync(Ct);

        var store = new PostgresFeedbackStore(_dataSource, new PostgresFeedbackStoreOptions { TableName = table });
        await store.EnsureSchemaAsync(Ct);
        var hook = new RecordingPublisher("hook");
        var options = new EventOptions { Source = "https://shop.example" };
        var eventing = (ITriageStore)EventingStore.Wrap(store, [hook], options);
        Assert.True(await eventing.SetStatusAsync(old, FeedbackStatus.Addressed, "fixed", Ct));
        using var relay = new EventRelay(store, [hook], options);
        await relay.RelayOnceAsync(Ct);
        Assert.Equal([ReportEvents.EventId(old, ReportEventTypes.StatusChanged, 1)], hook.Events.Select(e => e.Id));
    }

    [Fact]
    public async Task Keeps_the_payload_bytes_exactly()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "contract", "events", "golden")))
            dir = dir.Parent;
        var golden = File.ReadAllText(Path.Combine(dir!.FullName, "contract", "events", "golden", "report.created.json"));
        var (store, _) = await Fresh();
        var r = Services.Report();
        await store.SaveWithEventsAsync(r, [Entry(r, "hook", golden)], Ct);
        var claimed = Assert.Single(await store.ClaimPendingAsync("hook", 1, DateTimeOffset.UtcNow.AddSeconds(1), TimeSpan.FromMinutes(1), Ct));
        Assert.Equal(golden, claimed.Entry.Payload);
    }

    [Fact]
    public async Task Writes_the_outbox_schema_the_TypeScript_store_writes()
    {
        var (_, table) = await Fresh();
        await using var command = _dataSource.CreateCommand(
            $"SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name = '{table}_outbox'");
        Assert.Equal(
            "event_id:text,publisher:text,report_id:uuid,type:text,payload:text,state:text,attempts:integer,next_attempt_at:timestamp with time zone,"
            + "locked_until:timestamp with time zone,lease:text,created_at:timestamp with time zone,delivered_at:timestamp with time zone,dead_at:timestamp with time zone,last_error:text",
            (string?)await command.ExecuteScalarAsync(Ct));
        Assert.Equal(1, await Scalar($"SELECT count(*) FROM information_schema.columns WHERE table_name = '{table}' AND column_name = 'status_change_count'"));
    }

    [Fact]
    public async Task Lets_two_relays_race_on_one_table_without_sending_an_event_twice_within_its_lease()
    {
        var (store, _) = await Fresh();
        var publisher = new SlowRecordingPublisher("race");
        var options = new EventOptions { Source = "https://shop.example", BatchSize = 5, Interval = TimeSpan.FromMilliseconds(5) };
        var eventing = (ITriageStore)EventingStore.Wrap(store, [publisher], options);
        var ids = new List<string>();
        for (var i = 0; i < 40; i++)
        {
            var r = Services.Report();
            await eventing.SaveAsync(r, Ct);
            ids.Add(ReportEvents.EventId(r.Id, ReportEventTypes.Created, 1));
        }

        using var relayA = new EventRelay(store, [publisher], options);
        using var relayB = new EventRelay(store, [publisher], options);
        using var a = new EventRelayService(relayA, options);
        using var b = new EventRelayService(relayB, options);
        await a.StartAsync(Ct);
        await b.StartAsync(Ct);
        await Until(async () => (await store.GetOutboxStatsAsync("race", Ct)).Pending == 0);
        await Task.WhenAll(a.StopAsync(Ct), b.StopAsync(Ct));
        Assert.Equal(ids.Order(StringComparer.Ordinal), publisher.Sent.Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task Delivers_every_event_exactly_once_per_publisher_across_a_relay_restart_while_the_targets_were_down()
    {
        var hook = new RecordingPublisher("hook") { Down = true };
        var desk = new RecordingPublisher("desk", includeContactEmail: true) { Down = true };
        IEventPublisher[] publishers = [hook, desk];
        var (raw, table) = await Fresh();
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
            await Until(async () => await Scalar($"SELECT count(*) FROM {table}_outbox WHERE attempts = 0 OR last_error IS NULL") == 0);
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
        await Until(async () => (await raw.GetOutboxStatsAsync("hook", Ct)).Pending == 0 && (await raw.GetOutboxStatsAsync("desk", Ct)).Pending == 0);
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
    }

    private sealed class SlowRecordingPublisher(string name) : IEventPublisher
    {
        public System.Collections.Concurrent.ConcurrentQueue<string> Sent { get; } = new();

        public string Name => name;

        public async Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
        {
            Sent.Enqueue(outboxEvent.Id);
            // Slow enough that both relays are claiming while the other is publishing.
            await Task.Delay(5, cancellationToken);
        }
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync()
    {
        foreach (var table in _tables)
        {
            await using var drop = _dataSource.CreateCommand($"DROP TABLE IF EXISTS {table}_outbox, {table}");
            await drop.ExecuteNonQueryAsync();
        }

        await _dataSource.DisposeAsync();
    }
}
