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
}
