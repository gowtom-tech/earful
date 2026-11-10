using System.Diagnostics;
using System.Text.Json;
using Earful.Testing;

namespace Earful.Tests;

/// <summary>
/// Events carry the trace of the work that produced them (CloudEvents' distributed tracing extension,
/// docs/events.md), taken from <see cref="Activity.Current"/> when the outbox row is written, so a
/// consumer such as an agent working the report joins the visitor's trace. Nothing outside an activity.
/// </summary>
[Collection(nameof(TelemetryTests))] // shares the process-wide ActivitySource listeners
public sealed class EventTraceContextTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static (MemoryFeedbackStore Raw, IOutboxStore Store) Store()
    {
        var raw = new MemoryFeedbackStore();
        return (raw, (IOutboxStore)EventingStore.Wrap(raw, [new RecordingPublisher()], new EventOptions { Source = "https://shop.example" }));
    }

    private static FeedbackReport NewReport() => new()
    {
        Id = Guid.NewGuid(),
        Category = "bug",
        Message = "Pay does nothing",
        CreatedAt = DateTimeOffset.UtcNow,
    };

    private static JsonElement Event(MemoryFeedbackStore raw, string type) =>
        JsonDocument.Parse(Assert.Single(raw.Outbox.Values, d => d.Entry.Type == type).Payload).RootElement;

    private static Activity Started(string name, string? traceState = null)
    {
        var a = new Activity(name).SetIdFormat(ActivityIdFormat.W3C);
        a.ActivityTraceFlags = ActivityTraceFlags.Recorded;
        a.TraceStateString = traceState;
        return a.Start();
    }

    [Fact]
    public async Task A_created_event_carries_the_traceparent_and_tracestate_of_the_current_activity()
    {
        var (raw, store) = Store();
        using (var request = Started("request", "congo=t61rcWkgMzE"))
        {
            await store.SaveAsync(NewReport(), Ct);
            var e = Event(raw, ReportEventTypes.Created);
            Assert.Equal($"00-{request.TraceId}-{request.SpanId}-01", e.GetProperty("traceparent").GetString());
            Assert.Equal("congo=t61rcWkgMzE", e.GetProperty("tracestate").GetString());
        }
    }

    [Fact]
    public async Task A_status_change_carries_the_trace_of_the_request_that_made_it()
    {
        var (raw, store) = Store();
        var r = NewReport();
        await store.SaveAsync(r, Ct);
        using var triage = Started("triage");
        await store.SetStatusAsync(r.Id, "declined", null, Ct);
        var e = Event(raw, ReportEventTypes.StatusChanged);
        Assert.Equal($"00-{triage.TraceId}-{triage.SpanId}-01", e.GetProperty("traceparent").GetString());
        Assert.False(e.TryGetProperty("tracestate", out _));
    }

    [Fact]
    public async Task Outside_any_activity_an_event_has_no_trace_context()
    {
        Assert.Null(Activity.Current);
        var (raw, store) = Store();
        await store.SaveAsync(NewReport(), Ct);
        var e = Event(raw, ReportEventTypes.Created);
        Assert.False(e.TryGetProperty("traceparent", out _));
        Assert.False(e.TryGetProperty("tracestate", out _));
    }

    [Fact]
    public void Current_reads_the_current_activity_and_is_null_without_one()
    {
        Assert.Null(EventTraceContext.Current);
        using var a = Started("x", "rojo=00f067aa0ba902b7");
        Assert.Equal(new EventTraceContext($"00-{a.TraceId}-{a.SpanId}-01", "rojo=00f067aa0ba902b7"), EventTraceContext.Current);
    }

    [Fact]
    public async Task A_submitted_reports_event_is_in_the_same_trace_as_its_earful_report_submit_span()
    {
        var spans = new List<Activity>();
        using var listener = new ActivityListener
        {
            ShouldListenTo = s => s.Name == EarfulTelemetry.SourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = a =>
            {
                lock (spans)
                    spans.Add(a);
            },
        };
        ActivitySource.AddActivityListener(listener);
        var (raw, store) = Store();
        var service = new FeedbackService(store, [], InlineDispatcher.Instance, new FeedbackServiceOptions());

        SubmitResult result;
        ActivityTraceId trace;
        using (var request = Started("request")) // the app's request; other tests' reports are in other traces
        {
            trace = request.TraceId;
            result = await service.SubmitAsync(new RawSubmission { Category = "bug", Message = "Pay does nothing" }, cancellationToken: Ct);
        }

        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;
        List<Activity> mine;
        lock (spans)
            mine = [.. spans.Where(s => s.TraceId == trace)];
        var submit = Assert.Single(mine, s => s.OperationName == "earful.report.submit");
        Assert.Equal(id.ToString("D"), submit.GetTagItem("earful.report.id"));
        var traceparent = Event(raw, ReportEventTypes.Created).GetProperty("traceparent").GetString()!;
        Assert.StartsWith($"00-{submit.TraceId}-", traceparent, StringComparison.Ordinal);
    }

    // The work that happens later, in the background, stays in the report's trace: a queued
    // notification, and the relay's delivery of each event (a PRODUCER span, a child of the
    // traceparent the event carries, so the delivery sits in the visitor's trace).
    private static (List<Activity> Spans, ActivityListener Listener) Listen()
    {
        var spans = new List<Activity>();
        var listener = new ActivityListener
        {
            ShouldListenTo = s => s.Name == EarfulTelemetry.SourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = a =>
            {
                lock (spans)
                    spans.Add(a);
            },
        };
        ActivitySource.AddActivityListener(listener);
        return (spans, listener);
    }

    private static List<Activity> InTrace(List<Activity> spans, ActivityTraceId trace)
    {
        lock (spans)
            return [.. spans.Where(s => s.TraceId == trace)];
    }

    /// <summary>Holds the delivery, as a queue does, and runs it later on its own, with no ambient activity.</summary>
    private sealed class DeferredDispatcher : IFeedbackDispatcher
    {
        private readonly List<Func<Task>> _pending = [];

        public ValueTask DispatchAsync(FeedbackNotification notification, DeliverNotification deliver, CancellationToken cancellationToken = default)
        {
            _pending.Add(() => deliver(notification, CancellationToken.None));
            return ValueTask.CompletedTask;
        }

        public async Task RunAsync()
        {
            Task run;
            using (ExecutionContext.SuppressFlow()) // as a background worker: no request, no Activity.Current
                run = Task.Run(async () =>
                {
                    Assert.Null(Activity.Current);
                    foreach (var p in _pending)
                        await p();
                });
            await run;
        }
    }

    [Fact]
    public async Task A_notification_sent_later_by_a_queue_is_still_in_the_reports_trace()
    {
        var (spans, listener) = Listen();
        using var _ = listener;
        var dispatcher = new DeferredDispatcher();
        var service = new FeedbackService(new MemoryFeedbackStore(), [new RecordingNotifier()], dispatcher, new FeedbackServiceOptions());
        ActivityTraceId trace;
        using (var request = Started("request"))
        {
            trace = request.TraceId;
            await service.SubmitAsync(new RawSubmission { Category = "bug", Message = "Pay does nothing" }, cancellationToken: Ct);
        }

        await dispatcher.RunAsync();

        var mine = InTrace(spans, trace);
        var submit = Assert.Single(mine, s => s.OperationName == "earful.report.submit");
        var notify = Assert.Single(mine, s => s.OperationName == "earful.notify");
        Assert.Equal(submit.SpanId, notify.ParentSpanId);
    }

    [Fact]
    public async Task The_relay_delivers_each_event_as_a_producer_span_in_the_trace_it_carries()
    {
        var (spans, listener) = Listen();
        using var _ = listener;
        var hook = new RecordingPublisher("hook");
        var raw = new MemoryFeedbackStore();
        var store = (IOutboxStore)EventingStore.Wrap(raw, [hook], new EventOptions { Source = "https://shop.example" });
        var report = NewReport();
        ActivityTraceId trace;
        ActivitySpanId parent;
        using (var request = Started("request"))
        {
            (trace, parent) = (request.TraceId, request.SpanId);
            await store.SaveAsync(report, Ct);
        }

        using var relay = new EventRelay(store, [hook], new EventOptions { Source = "https://shop.example" });
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["hook"].Delivered);

        var deliver = Assert.Single(InTrace(spans, trace), s => s.OperationName == "earful.event.deliver");
        Assert.Equal(ActivityKind.Producer, deliver.Kind);
        Assert.Equal(parent, deliver.ParentSpanId);
        Assert.Equal("earful", deliver.GetTagItem("messaging.system"));
        Assert.Equal("send", deliver.GetTagItem("messaging.operation.type"));
        Assert.Equal("hook", deliver.GetTagItem("messaging.destination.name"));
        Assert.Equal(ReportEvents.EventId(report.Id, ReportEventTypes.Created, 1), deliver.GetTagItem("messaging.message.id"));
        Assert.Equal(ReportEventTypes.Created, deliver.GetTagItem("earful.event.type"));
        Assert.Equal(report.Id.ToString("D"), deliver.GetTagItem("earful.report.id"));
        Assert.NotEqual(ActivityStatusCode.Error, deliver.Status);
    }

    [Fact]
    public async Task A_failed_delivery_is_an_error_span_and_an_untraced_event_starts_its_own_trace()
    {
        var (spans, listener) = Listen();
        using var _ = listener;
        var hook = new RecordingPublisher("hook") { Down = true };
        var raw = new MemoryFeedbackStore();
        var store = (IOutboxStore)EventingStore.Wrap(raw, [hook], new EventOptions { Source = "https://shop.example" });
        var report = NewReport();
        await store.SaveAsync(report, Ct); // outside any activity: the event carries no trace

        using var relay = new EventRelay(store, [hook], new EventOptions { Source = "https://shop.example" });
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["hook"].Failed);

        Activity deliver;
        lock (spans)
            deliver = Assert.Single(spans, s => s.OperationName == "earful.event.deliver" && (string?)s.GetTagItem("earful.report.id") == report.Id.ToString("D"));
        Assert.Equal(ActivityStatusCode.Error, deliver.Status);
        Assert.Equal(default, deliver.ParentSpanId);
    }
}

