using System.Diagnostics.Metrics;
using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;

namespace Earful.Tests;

public class EventRelayTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static EventOptions Options(int maxAttempts = 10, TimeSpan? backoffBase = null) => new()
    {
        Source = "https://shop.example",
        MaxAttempts = maxAttempts,
        BackoffBase = backoffBase ?? TimeSpan.FromSeconds(10),
    };

    private static FeedbackReport NewReport() => new()
    {
        Id = Guid.NewGuid(),
        Category = "bug",
        Message = "It broke",
        ContactEmail = "me@example.com",
        CreatedAt = DateTimeOffset.UtcNow,
    };

    private static async Task<(MemoryFeedbackStore Raw, IOutboxStore Store, List<FeedbackReport> Reports)> Setup(
        IReadOnlyList<IEventPublisher> publishers, TimeProvider time, int reports = 1)
    {
        var raw = new MemoryFeedbackStore();
        var store = (IOutboxStore)EventingStore.Wrap(raw, publishers, Options(), time);
        var saved = new List<FeedbackReport>();
        for (var i = 0; i < reports; i++)
        {
            var r = NewReport();
            await store.SaveAsync(r, Ct);
            saved.Add(r);
        }

        return (raw, store, saved);
    }

    [Fact]
    public void Backoff_doubles_caps_and_jitters_between_half_and_all()
    {
        var b = TimeSpan.FromSeconds(1);
        var max = TimeSpan.FromMinutes(1);
        Assert.Equal(TimeSpan.FromSeconds(1), EventRelay.BackoffDelay(1, b, max, 0.999999));
        Assert.Equal(TimeSpan.FromMilliseconds(500), EventRelay.BackoffDelay(1, b, max, 0));
        Assert.Equal(TimeSpan.FromSeconds(8), EventRelay.BackoffDelay(4, b, max, 0.999999));
        Assert.Equal(max, EventRelay.BackoffDelay(30, b, max, 0.999999));
        var defaults = new EventOptions();
        var total = Enumerable.Range(1, 9).Sum(a => EventRelay.BackoffDelay(a, defaults.BackoffBase, defaults.BackoffMax, 0.999999).TotalHours);
        Assert.InRange(total, 20, 30);
    }

    [Fact]
    public void Fails_loudly_when_publishers_are_configured_and_the_store_has_no_outbox()
    {
        var plain = new PlainStore();
        var error = Assert.Throws<InvalidOperationException>(() => EventingStore.Wrap(plain, [new RecordingPublisher()], Options()));
        Assert.Contains("no outbox", error.Message, StringComparison.Ordinal);
        Assert.Throws<InvalidOperationException>(() => new EventRelay(plain, [new RecordingPublisher()], Options()));
        Assert.Same(plain, EventingStore.Wrap(plain, [], Options()));
    }

    [Fact]
    public void Refuses_duplicate_names_a_missing_source_and_a_lease_shorter_than_the_timeout()
    {
        var store = new MemoryFeedbackStore();
        Assert.Throws<InvalidOperationException>(() => EventingStore.Wrap(store, [new RecordingPublisher("x"), new RecordingPublisher("x")], Options()));
        Assert.Throws<InvalidOperationException>(() => EventingStore.Wrap(store, [new RecordingPublisher()], new EventOptions()));
        Assert.Throws<InvalidOperationException>(() => new EventRelay(store, [new RecordingPublisher()], new EventOptions { Source = "s", Lease = TimeSpan.FromSeconds(30) }));
    }

    [Fact]
    public async Task Writes_one_created_event_per_publisher_with_the_email_only_on_opt_in()
    {
        var raw = new MemoryFeedbackStore();
        var store = EventingStore.Wrap(raw, [new RecordingPublisher("hook"), new RecordingPublisher("desk", includeContactEmail: true)], Options());
        var r = NewReport();
        await store.SaveAsync(r, Ct);
        var hook = raw.Outbox[(ReportEvents.EventId(r.Id, ReportEventTypes.Created, 1), "hook")];
        var desk = raw.Outbox[(ReportEvents.EventId(r.Id, ReportEventTypes.Created, 1), "desk")];
        Assert.Equal(ReportEvents.Created(r, "https://shop.example"), hook.Payload);
        Assert.DoesNotContain("me@example.com", hook.Payload, StringComparison.Ordinal);
        Assert.Contains("\"contactEmail\":\"me@example.com\"", desk.Payload, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Writes_a_status_changed_event_when_the_status_changes_and_none_when_it_does_not()
    {
        var raw = new MemoryFeedbackStore();
        var store = (ITriageStore)EventingStore.Wrap(raw, [new RecordingPublisher("hook")], Options());
        var r = NewReport();
        await store.SaveAsync(r, Ct);
        Assert.True(await store.SetStatusAsync(r.Id, FeedbackStatus.Addressed, "fixed", Ct));
        Assert.True(await store.SetStatusAsync(r.Id, FeedbackStatus.Addressed, "fixed again", Ct));
        Assert.True(await store.SetStatusAsync(r.Id, FeedbackStatus.New, null, Ct));
        var changes = raw.Outbox.Values.Where(d => d.Entry.Type == ReportEventTypes.StatusChanged).Select(d => d.Entry.EventId).Order(StringComparer.Ordinal);
        Assert.Equal([ReportEvents.EventId(r.Id, ReportEventTypes.StatusChanged, 1), ReportEvents.EventId(r.Id, ReportEventTypes.StatusChanged, 2)], changes);
        Assert.False(await store.SetStatusAsync(Guid.NewGuid(), FeedbackStatus.Addressed, null, Ct));
    }

    [Fact]
    public async Task Publishes_the_stored_bytes_once_and_records_the_delivery()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var hook = new RecordingPublisher("hook");
        var (raw, store, reports) = await Setup([hook], time);
        using var relay = new EventRelay(store, [hook], Options(), time);
        Assert.Equal(new PublisherPass(1, 1, 0, 0), (await relay.RelayOnceAsync(Ct))["hook"]);
        var sent = Assert.Single(hook.Events);
        Assert.Equal(ReportEvents.EventId(reports[0].Id, ReportEventTypes.Created, 1), sent.Id);
        Assert.Equal(raw.Outbox.Values.Single().Payload, sent.Json);
        await relay.RelayOnceAsync(Ct);
        Assert.Single(hook.Events);
    }

    /// <summary>
    /// A store blip after a good send must not spend an attempt: the event was delivered, so it is
    /// neither failed nor dead, and it is sent again (consumers deduplicate by id). The same case as
    /// the TypeScript relay test; a refactor that folds "record" into the publish try breaks it.
    /// </summary>
    [Fact]
    public async Task Counts_an_event_it_sent_but_could_not_record_as_neither_failed_nor_dead()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var hook = new RecordingPublisher("hook");
        var (_, store, _) = await Setup([hook], time);
        using var relay = new EventRelay(new RecordFails(store), [hook], Options(), time);
        Assert.Equal(new PublisherPass(1, 0, 0, 0), (await relay.RelayOnceAsync(Ct))["hook"]);
        Assert.Single(hook.Events);
    }

    /// <summary>An outbox store whose MarkDeliveredAsync always throws; everything else is the inner store's.</summary>
    private sealed class RecordFails(IOutboxStore inner) : IOutboxStore
    {
        public Task<bool> MarkDeliveredAsync(string eventId, string publisher, string lease, DateTimeOffset at, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException("db down");

        public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default) => inner.SaveAsync(report, cancellationToken);

        public Task<IReadOnlyList<FeedbackReport>> ListAsync(string? status = null, int limit = 50, CancellationToken cancellationToken = default) =>
            inner.ListAsync(status, limit, cancellationToken);

        public Task<FeedbackReport?> FindAsync(string idOrPrefix, CancellationToken cancellationToken = default) => inner.FindAsync(idOrPrefix, cancellationToken);

        public Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default) =>
            inner.SetStatusAsync(id, status, resolution, cancellationToken);

        public Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default) =>
            inner.AnonymizeReporterAsync(reporterId, cancellationToken);

        public Task SaveWithEventsAsync(FeedbackReport report, IReadOnlyList<OutboxEntry> entries, CancellationToken cancellationToken = default) =>
            inner.SaveWithEventsAsync(report, entries, cancellationToken);

        public Task<bool> SetStatusWithEventsAsync(
            Guid id, string status, string? resolution, Func<StatusChange, IReadOnlyList<OutboxEntry>> entries, CancellationToken cancellationToken = default) =>
            inner.SetStatusWithEventsAsync(id, status, resolution, entries, cancellationToken);

        public Task<IReadOnlyList<ClaimedDelivery>> ClaimPendingAsync(string publisher, int limit, DateTimeOffset now, TimeSpan lease, CancellationToken cancellationToken = default) =>
            inner.ClaimPendingAsync(publisher, limit, now, lease, cancellationToken);

        public Task<bool> MarkFailedAsync(string eventId, string publisher, string lease, string lastError, DateTimeOffset nextAttemptAt, CancellationToken cancellationToken = default) =>
            inner.MarkFailedAsync(eventId, publisher, lease, lastError, nextAttemptAt, cancellationToken);

        public Task<bool> MarkDeadAsync(string eventId, string publisher, string lease, string lastError, DateTimeOffset at, CancellationToken cancellationToken = default) =>
            inner.MarkDeadAsync(eventId, publisher, lease, lastError, at, cancellationToken);

        public Task<bool> ReleaseAsync(string eventId, string publisher, string lease, CancellationToken cancellationToken = default) =>
            inner.ReleaseAsync(eventId, publisher, lease, cancellationToken);

        public Task<int> RedriveAsync(RedriveFilter filter, DateTimeOffset now, CancellationToken cancellationToken = default) =>
            inner.RedriveAsync(filter, now, cancellationToken);

        public Task<OutboxStats> GetOutboxStatsAsync(string publisher, CancellationToken cancellationToken = default) =>
            inner.GetOutboxStatsAsync(publisher, cancellationToken);
    }

    [Fact]
    public async Task Retries_after_the_backoff_not_before()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var hook = new RecordingPublisher("hook") { Down = true };
        var (_, store, _) = await Setup([hook], time);
        using var relay = new EventRelay(store, [hook], Options(), time, random: () => 0.999999);
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["hook"].Failed);
        hook.Down = false;
        time.Advance(TimeSpan.FromSeconds(9));
        Assert.Equal(0, (await relay.RelayOnceAsync(Ct))["hook"].Claimed);
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["hook"].Delivered);
    }

    [Fact]
    public async Task Dead_letters_after_max_attempts_and_delivers_after_a_redrive()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var hook = new RecordingPublisher("hook") { Down = true };
        var (raw, store, _) = await Setup([hook], time);
        using var relay = new EventRelay(store, [hook], Options(maxAttempts: 3, backoffBase: TimeSpan.FromSeconds(1)), time);
        for (var i = 0; i < 5; i++)
        {
            await relay.RelayOnceAsync(Ct);
            time.Advance(TimeSpan.FromSeconds(10));
        }

        var delivery = raw.Outbox.Values.Single();
        Assert.Equal(("dead", 3, "hook is down"), (delivery.State, delivery.Attempts, delivery.LastError));
        Assert.Equal(new OutboxStats(0, 1, null), (await relay.GetStatsAsync(Ct))["hook"]);
        hook.Down = false;
        Assert.Equal(1, await store.RedriveAsync(new RedriveFilter("hook"), time.GetUtcNow(), Ct));
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["hook"].Delivered);
    }

    [Fact]
    public async Task Keeps_publishers_apart()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var good = new RecordingPublisher("good");
        var bad = new RecordingPublisher("bad") { Down = true };
        var (_, store, _) = await Setup([good, bad], time, reports: 3);
        using var relay = new EventRelay(store, [good, bad], Options(), time);
        var pass = await relay.RelayOnceAsync(Ct);
        Assert.Equal(new PublisherPass(3, 3, 0, 0), pass["good"]);
        Assert.Equal(new PublisherPass(3, 0, 3, 0), pass["bad"]);
        bad.Down = false;
        time.Advance(TimeSpan.FromDays(1));
        await relay.RelayOnceAsync(Ct);
        Assert.Equal(3, good.Events.Count);
        Assert.Equal(3, bad.Events.Count);
    }

    [Fact]
    public async Task Puts_who_changed_the_status_and_why_on_the_event_only_when_given()
    {
        var services = new ServiceCollection();
        var raw = new MemoryFeedbackStore();
        services.AddEarful(o => o.Events.Source = "https://shop.example").AddStore(_ => raw).AddEventPublisher(_ => new RecordingPublisher("hook"));
        using var sp = services.BuildServiceProvider();
        var triage = sp.GetRequiredService<ITriageStore>();
        var r = NewReport();
        await triage.SaveAsync(r, Ct);
        Assert.True(await triage.SetStatusAsync(r.Id, FeedbackStatus.Dismissed, "spam", new StatusChangeDetails("agent:triage-bot", "Looks automated"), Ct));
        Assert.True(await triage.SetStatusAsync(r.Id, FeedbackStatus.New, null, Ct));
        var first = raw.Outbox[(ReportEvents.EventId(r.Id, ReportEventTypes.StatusChanged, 1), "hook")].Payload;
        var second = raw.Outbox[(ReportEvents.EventId(r.Id, ReportEventTypes.StatusChanged, 2), "hook")].Payload;
        Assert.Contains("\"actor\":\"agent:triage-bot\",\"reason\":\"Looks automated\"}", first, StringComparison.Ordinal);
        Assert.DoesNotContain("actor", second, StringComparison.Ordinal);

        // A store without events just sets the status.
        var plain = new MemoryFeedbackStore();
        await plain.SaveAsync(r, Ct);
        Assert.True(await plain.SetStatusAsync(r.Id, FeedbackStatus.Addressed, null, new StatusChangeDetails("x"), Ct));
        Assert.Empty(plain.Outbox);
    }

    [Fact]
    public async Task Relays_an_event_type_it_has_never_heard_of_untouched()
    {
        var hook = new RecordingPublisher("hook");
        var raw = new MemoryFeedbackStore();
        var r = NewReport();
        const string type = "dev.earful.report.decision_recorded.v1";
        var json = "{\"type\":\"" + type + "\",\"data\":{\"decision\":\"pursue\"}}";
        await raw.SaveWithEventsAsync(r, [new OutboxEntry($"{r.Id}:{type}:1", "hook", type, r.Id, json, DateTimeOffset.UtcNow)], Ct);
        using var relay = new EventRelay(raw, [hook], Options());
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["hook"].Delivered);
        Assert.Equal(new OutboxEvent($"{r.Id}:{type}:1", type, r.Id, json), Assert.Single(hook.Events));
    }

    [Fact]
    public async Task Hands_back_what_it_could_not_send_within_its_lease_without_spending_an_attempt_rather_than_send_it_late()
    {
        // Each publish takes 40 ms of a 100 ms lease with a 60 ms timeout, so only two fit: a third
        // could still be running when the lease runs out and another relay claims it.
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var slow = new ClockPublisher("slow", time, TimeSpan.FromMilliseconds(40));
        var (raw, store, _) = await Setup([slow], time, reports: 6);
        var options = new EventOptions { Source = "s", Lease = TimeSpan.FromMilliseconds(100), PublishTimeout = TimeSpan.FromMilliseconds(60) };
        using var relay = new EventRelay(store, [slow], options, time);
        Assert.Equal(new PublisherPass(6, 2, 0, 0, 4), (await relay.RelayOnceAsync(Ct))["slow"]);
        var waiting = raw.Outbox.Values.Where(d => d.State == "pending").ToList();
        Assert.Equal(4, waiting.Count);
        Assert.All(waiting, d => Assert.Equal((0, DateTimeOffset.UnixEpoch), (d.Attempts, d.LockedUntil)));
        await relay.RelayOnceAsync(Ct);
        await relay.RelayOnceAsync(Ct);
        Assert.Equal(6, slow.Sent.Count);
        Assert.Equal(6, slow.Sent.Distinct().Count());
    }

    [Fact]
    public async Task Hands_back_what_it_leased_but_had_not_sent_when_stopped_without_spending_an_attempt_or_losing_the_last_error()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var down = new RecordingPublisher("hook") { Down = true };
        var (raw, store, _) = await Setup([down], time, reports: 2);
        using (var first = new EventRelay(store, [down], Options(), time))
            await first.RelayOnceAsync(Ct);
        time.Advance(TimeSpan.FromDays(1));
        var lastError = raw.Outbox.Values.First().LastError;

        var hook = new GatePublisher("hook");
        using var relay = new EventRelay(store, [hook], Options(), time);
        using var stopping = new CancellationTokenSource();
        var pass = relay.RelayOnceAsync(stopping.Token);
        await hook.Started.Task.WaitAsync(Ct);
        await stopping.CancelAsync();
        hook.Finish.SetResult();
        Assert.Equal(new PublisherPass(2, 1, 0, 0, 1), (await pass)["hook"]);
        var back = Assert.Single(raw.Outbox.Values, d => d.State == "pending");
        Assert.Equal((1, lastError, (string?)null), (back.Attempts, back.LastError, back.Lease));
        Assert.True(back.NextAttemptAt <= time.GetUtcNow());
    }

    [Fact]
    public async Task Runs_each_publisher_on_its_own_schedule_so_a_slow_one_does_not_hold_up_the_others()
    {
        var slow = new GatePublisher("slow");
        var fast = new RecordingPublisher("fast");
        var (_, store, _) = await Setup([slow, fast], TimeProvider.System, reports: 3);

        // One delivery per pass and a long interval: the fast publisher needs three passes in a row.
        var options = new EventOptions { Source = "s", BatchSize = 1, Interval = TimeSpan.FromMinutes(1) };
        using var relay = new EventRelay(store, [slow, fast], options);
        using var service = new EventRelayService(relay, options);
        await service.StartAsync(Ct);
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (fast.Events.Count < 3 && DateTime.UtcNow < deadline)
            await Task.Delay(5, Ct);
        Assert.Equal(3, fast.Events.Count);
        slow.Finish.SetResult();
        await service.StopAsync(Ct);
    }

    private sealed class GatePublisher(string name) : IEventPublisher
    {
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Finish { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public string Name => name;

        public Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
        {
            Started.TrySetResult();
            return Finish.Task;
        }
    }

    private sealed class ClockPublisher(string name, FakeTimeProvider time, TimeSpan each) : IEventPublisher
    {
        public List<string> Sent { get; } = [];

        public string Name => name;

        public Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
        {
            time.Advance(each);
            Sent.Add(outboxEvent.Id);
            return Task.CompletedTask;
        }
    }

    [Fact]
    public async Task Times_out_a_hanging_publish_and_retries_it()
    {
        var hanging = new HangingPublisher();
        var (_, store, _) = await Setup([hanging], TimeProvider.System);
        using var relay = new EventRelay(store, [hanging], new EventOptions { Source = "s", PublishTimeout = TimeSpan.FromMilliseconds(50) });
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["hanging"].Failed);
    }

    [Fact]
    public async Task Publishes_pending_and_oldest_age_gauges_per_publisher()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var hook = new RecordingPublisher("gauged") { Down = true };
        var (_, store, _) = await Setup([hook], time, reports: 2);
        using var relay = new EventRelay(store, [hook], Options(), time);
        var seen = new Dictionary<string, double>(StringComparer.Ordinal);
        using var listener = new MeterListener();
        listener.InstrumentPublished = (instrument, l) =>
        {
            if (instrument.Meter.Name == EventRelay.MeterName)
                l.EnableMeasurementEvents(instrument);
        };
        listener.SetMeasurementEventCallback<long>((i, v, tags, _) => Record(i, v, tags));
        listener.SetMeasurementEventCallback<double>((i, v, tags, _) => Record(i, v, tags));
        listener.Start();
        await relay.RelayOnceAsync(Ct);
        await relay.GetStatsAsync(Ct);
        time.Advance(TimeSpan.FromMinutes(1));
        listener.RecordObservableInstruments();
        Assert.Equal(2, seen["earful.events.pending"]);
        Assert.Equal(2, seen["earful.events.failed"]);
        Assert.InRange(seen["earful.events.oldest_pending_age"], 59, 61);

        void Record(Instrument i, double v, ReadOnlySpan<KeyValuePair<string, object?>> tags)
        {
            foreach (var t in tags)
            {
                if (t.Key == "publisher" && (string?)t.Value == "gauged")
                    seen[i.Name] = i is Counter<long> ? seen.GetValueOrDefault(i.Name) + v : v;
            }
        }
    }

    [Fact]
    public async Task Delivers_every_event_exactly_once_per_publisher_across_a_restart_while_the_target_was_down()
    {
        var hook = new RecordingPublisher("hook") { Down = true };
        var desk = new RecordingPublisher("desk", includeContactEmail: true) { Down = true };
        var raw = new MemoryFeedbackStore();
        var options = new EventOptions
        {
            Source = "https://shop.example",
            Interval = TimeSpan.FromMilliseconds(5),
            BackoffBase = TimeSpan.FromMilliseconds(5),
            BackoffMax = TimeSpan.FromMilliseconds(20),

            // Out of reach: how many attempts fit in the outage depends on the machine.
            MaxAttempts = 1_000,
        };
        var store = (ITriageStore)EventingStore.Wrap(raw, [hook, desk], options);

        // 1. The publishers are down. 2. Reports arrive (and a status change).
        using (var relay = new EventRelay(store, [hook, desk], options))
        {
            using var first = new EventRelayService(relay, options);
            await first.StartAsync(Ct);
            for (var i = 0; i < 5; i++)
                await store.SaveAsync(NewReport(), Ct);
            await store.SetStatusAsync(raw.Reports.Keys.First(), FeedbackStatus.Addressed, "done", Ct);
            // Wait until the outage has actually been met: every delivery tried and failed at least once.
            var outage = DateTime.UtcNow.AddSeconds(10);
            while (!(raw.Outbox.Count == 12 && raw.Outbox.Values.All(d => d.Attempts >= 1 && d.LastError is not null)) && DateTime.UtcNow < outage)
                await Task.Delay(10, Ct);
            Assert.Empty(hook.Events);

            // 3. The relay stops (a deploy) ...
            await first.StopAsync(Ct);
        }

        // ... and a new one starts. 4. The publishers come back.
        using var relay2 = new EventRelay(store, [hook, desk], options);
        using var second = new EventRelayService(relay2, options);
        await second.StartAsync(Ct);
        hook.Down = false;
        desk.Down = false;
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while ((hook.Events.Count < 6 || desk.Events.Count < 6) && DateTime.UtcNow < deadline)
            await Task.Delay(10, Ct);
        await Task.Delay(50, Ct);
        await second.StopAsync(Ct);

        // 5. Every event, exactly once per publisher, by id.
        var expected = raw.Reports.Keys.Select(id => ReportEvents.EventId(id, ReportEventTypes.Created, 1))
            .Append(ReportEvents.EventId(raw.Reports.Keys.First(), ReportEventTypes.StatusChanged, 1))
            .Order(StringComparer.Ordinal);
        Assert.Equal(expected, hook.Events.Select(e => e.Id).Order(StringComparer.Ordinal));
        Assert.Equal(expected, desk.Events.Select(e => e.Id).Order(StringComparer.Ordinal));
        Assert.Equal(new OutboxStats(0, 0, null), (await relay2.GetStatsAsync(Ct))["hook"]);
    }

    [Fact]
    public async Task Registration_wraps_the_store_registers_one_relay_and_fails_startup_without_an_outbox()
    {
        var services = new ServiceCollection();
        var raw = new MemoryFeedbackStore();
        services.AddEarful(o => o.Events.Source = "https://shop.example")
            .AddStore(_ => raw)
            .AddEventPublisher(_ => new RecordingPublisher("a"))
            .AddEventPublisher(_ => new RecordingPublisher("b"));
        using var sp = services.BuildServiceProvider();
        Assert.Single(sp.GetServices<IHostedService>().OfType<EventRelayService>());
        var triage = sp.GetRequiredService<ITriageStore>();
        Assert.NotSame(raw, triage);
        Assert.Same(triage, sp.GetRequiredService<IFeedbackStore>());
        var r = NewReport();
        await triage.SaveAsync(r, Ct);
        await triage.SetStatusAsync(r.Id, FeedbackStatus.Dismissed, null, Ct);
        Assert.Equal(4, raw.Outbox.Count);

        var bad = new ServiceCollection();
        bad.AddEarful(o => o.Events.Source = "https://shop.example").AddStore(_ => new PlainStore()).AddEventPublisher(_ => new RecordingPublisher());
        using var badSp = bad.BuildServiceProvider();
        Assert.Throws<InvalidOperationException>(() => badSp.GetServices<IHostedService>().ToList());

        var none = new ServiceCollection();
        none.AddEarful().AddStore(_ => raw);
        using var noneSp = none.BuildServiceProvider();
        Assert.Same(raw, noneSp.GetRequiredService<ITriageStore>());
        Assert.Empty(noneSp.GetServices<IHostedService>().OfType<EventRelayService>());
    }

    private sealed class PlainStore : IFeedbackStore
    {
        public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default) => Task.CompletedTask;
    }

    private sealed class HangingPublisher : IEventPublisher
    {
        public string Name => "hanging";

        public Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken) => Task.Delay(Timeout.Infinite, cancellationToken);
    }
}
