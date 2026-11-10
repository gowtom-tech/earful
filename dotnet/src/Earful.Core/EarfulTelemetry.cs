using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Earful;

/// <summary>
/// The names of Earful's own OpenTelemetry signals. Earful uses System.Diagnostics only, so an app
/// without OpenTelemetry pays nothing; with it, listen to both:
/// <code>
/// builder.Services.AddOpenTelemetry()
///     .WithTracing(t => t.AddSource(EarfulTelemetry.SourceName))
///     .WithMetrics(m => m.AddMeter(EarfulTelemetry.MeterName));
/// </code>
/// Spans: <c>earful.report.submit</c> (one per report) with children <c>earful.attachments.process</c>,
/// <c>earful.files.save</c>, <c>earful.store.save</c> and <c>earful.notify</c> (one per notifier).
/// Metrics: <c>earful.reports</c> (by category and outcome), <c>earful.notifications</c> (by notifier and
/// outcome), and the event relay's <c>earful.events.*</c>. Logs: one <c>earful.report.received</c> record
/// per report. None of them ever carries the reply email or the visitor's words.
/// </summary>
public static class EarfulTelemetry
{
    /// <summary>The ActivitySource name: <c>"Earful"</c>.</summary>
    public const string SourceName = "Earful";

    /// <summary>The Meter name: <c>"Earful"</c>.</summary>
    public const string MeterName = "Earful";

    internal static readonly ActivitySource Source = new(SourceName);

    internal static readonly Meter Meter = new(MeterName);

    internal static readonly Counter<long> Reports =
        Meter.CreateCounter<long>("earful.reports", unit: "{report}", description: "Reports submitted, by category and outcome (accepted, refused).");

    internal static readonly Counter<long> Notifications =
        Meter.CreateCounter<long>("earful.notifications", unit: "{notification}", description: "Notifier deliveries, by notifier and outcome (sent, failed).");
}
