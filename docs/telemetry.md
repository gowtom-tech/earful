# Telemetry (OpenTelemetry)

Earful reports on itself through the standard OpenTelemetry signals, so a report shows up next to
the rest of your app's traces, metrics and logs. It depends on no OpenTelemetry package: .NET uses
`System.Diagnostics` (`ActivitySource`, `Meter`) and `ILogger`, so an app without OpenTelemetry pays
nothing for it.

**Never in any signal:** the reply email, the visitor's message, or file contents. Reports carry their
id, short reference, category, page path and counts.

## Turning it on (.NET)

```csharp
builder.Services.AddOpenTelemetry()
    .WithTracing(t => t.AddSource(EarfulTelemetry.SourceName))   // "Earful"
    .WithMetrics(m => m.AddMeter(EarfulTelemetry.MeterName));    // "Earful"
```

Logs come through `ILogger` as usual; with OpenTelemetry's logging provider they are exported as log
records with the event name below.

The TypeScript packages will emit the same names through `@opentelemetry/api` (a no-op without an
SDK); until then, TypeScript has `relay.stats()` and `onStats` for the event relay
([events.md](events.md#operating-it)).

## Spans

One trace per report, as a child of the request that submitted it:

| Span | Kind | Attributes |
|---|---|---|
| `earful.report.submit` | internal | `earful.report.id`, `earful.report.short_ref`, `earful.report.category`, `url.path`, `earful.report.files` (kept after sanitising), `earful.report.outcome` (`accepted` or `refused`) |
| `earful.attachments.process` | internal | `earful.attachments.kept` |
| `earful.files.save` | internal | error status when the file store failed (the report is kept without its files) |
| `earful.store.save` | internal | error status when the report could not be stored |
| `earful.notify` | internal | `earful.notifier`; error status when that notifier failed |

A refused report (validation) is `refused`, not an error: it is the visitor's mistake, not yours.

## Metrics

| Instrument | Type | Attributes |
|---|---|---|
| `earful.reports` | counter | `earful.report.category` (`bug`, `idea`, `other`; `unknown` for a refused report with any other value, so a stranger cannot mint series), `earful.report.outcome` |
| `earful.notifications` | counter | `earful.notifier`, `earful.notification.outcome` (`sent`, `failed`) |
| `earful.events.delivered`, `.failed`, `.dead_lettered` | counters | `publisher` (report events, [events.md](events.md)) |
| `earful.events.pending`, `.dead`, `.oldest_pending_age` (s) | gauges | `publisher` |

Alert on `earful.events.dead > 0` and on `earful.events.oldest_pending_age` growing: either means a
consumer is not getting your reports.

## Logs

One record per stored report: event `earful.report.received` (event id 1001), level Information, with
`ReportId`, `ShortRef`, `Category`, `Page`, `Files` and `ReplyPossible`. Failures (a file store, a
notifier, a dispatch) are warnings with the report id, as before.

## Contributing

Names follow OpenTelemetry's conventions: lowercase, dot-separated, `earful.` for Earful's own
attributes, standard ones (`url.path`) where they exist. A new span or instrument needs a test in
`dotnet/tests/Earful.Tests/TelemetryTests.cs` (an `ActivityListener` and a `MeterListener` see
everything Earful emits) and a row here. Keep anything a visitor typed out of attributes, and keep
attribute values from a fixed set wherever they become metric dimensions.
