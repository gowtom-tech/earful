using System.Diagnostics;
using System.Diagnostics.Metrics;
using Earful.Testing;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Time.Testing;

namespace Earful.Tests;

/// <summary>
/// OpenTelemetry from the library itself (ExecPlan ChooseLocal 20261109-2245, milestone 7): spans from
/// an ActivitySource named "Earful", metrics on the "Earful" meter, and one structured log record per
/// report (an OpenTelemetry event once an app exports logs). No OpenTelemetry package: System.Diagnostics
/// only, so an app without OpenTelemetry pays nothing. Never the reply email or the visitor's words.
/// </summary>
// ActivitySource and Meter listeners are process-wide: they also hear every other test that submits a
// report in parallel. Each test runs its work under its own root activity (InTrace) and reads only
// the spans and measurements of that trace.
[Collection(nameof(TelemetryTests))]
public sealed class TelemetryTests : IDisposable
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;
    private readonly List<Activity> _spans = [];
    private readonly ActivityListener _activities;
    private readonly MeterListener _meters = new();
    private readonly List<(ActivityTraceId? Trace, string Name, long Value, Dictionary<string, object?> Tags)> _counts = [];
    private ActivityTraceId _trace;
    private readonly MemoryFeedbackStore _store = new();
    private readonly CapturingLogger _log = new();

    public TelemetryTests()
    {
        _activities = new ActivityListener
        {
            ShouldListenTo = s => s.Name == EarfulTelemetry.SourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = a =>
            {
                lock (_spans)
                    _spans.Add(a);
            },
        };
        ActivitySource.AddActivityListener(_activities);
        _meters.InstrumentPublished = (instrument, l) =>
        {
            if (instrument.Meter.Name == EarfulTelemetry.MeterName)
                l.EnableMeasurementEvents(instrument);
        };
        _meters.SetMeasurementEventCallback<long>((i, v, tags, _) =>
        {
            var d = new Dictionary<string, object?>(StringComparer.Ordinal);
            foreach (var t in tags)
                d[t.Key] = t.Value;
            lock (_counts)
                _counts.Add((Activity.Current?.TraceId, i.Name, v, d));
        });
        _meters.Start();
    }

    private FeedbackService Service(params INotifier[] notifiers) =>
        new(_store, notifiers.Length > 0 ? notifiers : [new RecordingNotifier()], InlineDispatcher.Instance,
            new FeedbackServiceOptions { AppName = "Acme" }, new MemoryFileStore(),
            new FakeTimeProvider(new DateTimeOffset(2026, 11, 10, 10, 0, 0, TimeSpan.Zero)), _log);

    private async Task<T> InTrace<T>(Func<Task<T>> work)
    {
        using var root = new Activity("test").SetIdFormat(ActivityIdFormat.W3C).Start();
        _trace = root.TraceId;
        return await work();
    }

    private List<Activity> Spans
    {
        get
        {
            lock (_spans)
                return [.. _spans.Where(s => s.TraceId == _trace)];
        }
    }

    private List<(string Name, long Value, Dictionary<string, object?> Tags)> Counts
    {
        get
        {
            lock (_counts)
                return [.. _counts.Where(c => c.Trace == _trace).Select(c => (c.Name, c.Value, c.Tags))];
        }
    }

    private Activity Span(string name) => Assert.Single(Spans, s => s.OperationName == name);

    [Fact]
    public async Task A_report_is_one_span_with_a_child_per_step()
    {
        var result = await InTrace(() => Service().SubmitAsync(
            new RawSubmission { Category = "bug", Message = "Checkout fails", ContactEmail = "me@example.com", Page = "/checkout?step=2", Files = [SampleFiles.Create(FileKind.Png)] },
            cancellationToken: Ct));
        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;

        var root = Span("earful.report.submit");
        Assert.Equal(ActivityKind.Internal, root.Kind);
        Assert.Equal(id.ToString("D"), root.GetTagItem("earful.report.id"));
        Assert.Equal(id.ToString("N")[..8], root.GetTagItem("earful.report.short_ref"));
        Assert.Equal("bug", root.GetTagItem("earful.report.category"));
        Assert.Equal("/checkout", root.GetTagItem("url.path"));
        Assert.Equal("accepted", root.GetTagItem("earful.report.outcome"));
        Assert.Equal(1, root.GetTagItem("earful.report.files"));
        foreach (var step in new[] { "earful.attachments.process", "earful.files.save", "earful.store.save", "earful.notify" })
            Assert.Equal(root.SpanId, Span(step).ParentSpanId);
        Assert.Equal("recording", Span("earful.notify").GetTagItem("earful.notifier"));
        foreach (var span in Spans)
        {
            foreach (var tag in span.Tags)
            {
                Assert.DoesNotContain("me@example.com", tag.Value ?? "", StringComparison.Ordinal);
                Assert.DoesNotContain("Checkout fails", tag.Value ?? "", StringComparison.Ordinal);
            }
        }
    }

    [Fact]
    public async Task Each_step_span_covers_its_step_only()
    {
        await InTrace(() => Service().SubmitAsync(new RawSubmission { Message = "m", Files = [SampleFiles.Create(FileKind.Png)] }, cancellationToken: Ct));
        var steps = new[] { "earful.attachments.process", "earful.files.save", "earful.store.save", "earful.notify" }.Select(Span).ToList();
        for (var i = 1; i < steps.Count; i++)
        {
            var before = steps[i - 1];
            Assert.True(before.StartTimeUtc + before.Duration <= steps[i].StartTimeUtc,
                $"{before.OperationName} must end before {steps[i].OperationName} starts");
        }
    }

    [Fact]
    public async Task A_refused_reports_category_is_a_known_one_or_unknown_never_free_text()
    {
        await InTrace(() => Service().SubmitAsync(new RawSubmission { Category = "spam-" + Guid.NewGuid(), Message = "" }, cancellationToken: Ct));
        Assert.Contains(Counts, c => c.Name == "earful.reports" && (string?)c.Tags["earful.report.category"] == "unknown");
    }

    [Fact]
    public async Task A_refused_report_is_recorded_as_refused_not_as_an_error()
    {
        await InTrace(() => Service().SubmitAsync(new RawSubmission { Message = "" }, cancellationToken: Ct));
        var root = Span("earful.report.submit");
        Assert.Equal("refused", root.GetTagItem("earful.report.outcome"));
        Assert.NotEqual(ActivityStatusCode.Error, root.Status);
        Assert.Contains(Counts, c => c.Name == "earful.reports" && c.Value == 1 && (string?)c.Tags["earful.report.outcome"] == "refused");
    }

    [Fact]
    public async Task Counts_reports_by_category_and_outcome_and_notifications_by_notifier_and_outcome()
    {
        await InTrace(() => Service(new RecordingNotifier(), new FailingNotifier()).SubmitAsync(new RawSubmission { Category = "idea", Message = "Dark mode" }, cancellationToken: Ct));

        Assert.Contains(Counts, c => c.Name == "earful.reports" && (string?)c.Tags["earful.report.category"] == "idea" && (string?)c.Tags["earful.report.outcome"] == "accepted");
        Assert.Contains(Counts, c => c.Name == "earful.notifications" && (string?)c.Tags["earful.notifier"] == "recording" && (string?)c.Tags["earful.notification.outcome"] == "sent");
        Assert.Contains(Counts, c => c.Name == "earful.notifications" && (string?)c.Tags["earful.notifier"] == "failing" && (string?)c.Tags["earful.notification.outcome"] == "failed");
        var failed = Assert.Single(Spans, s => s.OperationName == "earful.notify" && (string?)s.GetTagItem("earful.notifier") == "failing");
        Assert.Equal(ActivityStatusCode.Error, failed.Status);
    }

    [Fact]
    public async Task One_structured_log_record_per_report_named_earful_report_received_without_the_visitors_words()
    {
        var result = await InTrace(() => Service().SubmitAsync(new RawSubmission { Category = "bug", Message = "Secret words", ContactEmail = "me@example.com", Page = "/a" }, cancellationToken: Ct));
        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;

        var record = Assert.Single(_log.Records, r => r.EventName == "earful.report.received");
        Assert.Equal(LogLevel.Information, record.Level);
        Assert.Equal(id.ToString("D"), record.State["ReportId"]?.ToString());
        Assert.Equal(id.ToString("N")[..8], record.State["ShortRef"]);
        Assert.Equal("bug", record.State["Category"]);
        Assert.Equal("/a", record.State["Page"]);
        Assert.Equal(0, record.State["Files"]);
        Assert.Equal(true, record.State["ReplyPossible"]);
        var all = string.Join(" ", record.State.Values) + record.Message;
        Assert.DoesNotContain("Secret words", all, StringComparison.Ordinal);
        Assert.DoesNotContain("me@example.com", all, StringComparison.Ordinal);
    }

    [Fact]
    public void Names_apps_can_listen_to()
    {
        Assert.Equal("Earful", EarfulTelemetry.SourceName);
        Assert.Equal("Earful", EarfulTelemetry.MeterName);
        Assert.Equal(EventRelay.MeterName, EarfulTelemetry.MeterName);
    }

    public void Dispose()
    {
        _activities.Dispose();
        _meters.Dispose();
    }

    private sealed class FailingNotifier : INotifier
    {
        public string Name => "failing";

        public Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException("down");
    }

    private sealed class CapturingLogger : ILogger<FeedbackService>
    {
        public List<(string? EventName, LogLevel Level, string Message, Dictionary<string, object?> State)> Records { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            var values = new Dictionary<string, object?>(StringComparer.Ordinal);
            if (state is IEnumerable<KeyValuePair<string, object?>> pairs)
            {
                foreach (var p in pairs)
                    values[p.Key] = p.Value;
            }

            lock (Records)
                Records.Add((eventId.Name, logLevel, formatter(state, exception), values));
        }
    }
}
