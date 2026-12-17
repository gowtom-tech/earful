# Telemetry (OpenTelemetry)

Earful reports on itself through the standard OpenTelemetry signals, so a report shows up next to
the rest of your app's traces, metrics and logs. TypeScript, .NET and Java emit the same names. .NET
uses `System.Diagnostics` (`ActivitySource`, `Meter`) and `ILogger`; TypeScript uses
`@opentelemetry/api` only, a peer dependency that does nothing until your app registers an SDK; Java
uses `io.opentelemetry:opentelemetry-api` only, which does nothing until your app registers an SDK
or runs the OpenTelemetry Java agent. An app without OpenTelemetry pays nothing for it.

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

## Turning it on (TypeScript)

Register an OpenTelemetry SDK the way you already do (for Node, `@opentelemetry/sdk-node`). The
spans come from the tracer `"Earful"` (`TELEMETRY_NAME`) and the counters from the meter of the same
name, both looked up on every report, so registering the SDK after importing Earful is fine.
`@opentelemetry/api` (`^1.9.0`) is a peer dependency: install it if nothing else has.

The TypeScript event relay reports through `relay.stats()` and `onStats` rather than metrics
([events.md](events.md#operating-it)); its `earful.events.*` instruments below are .NET and Java only
for now. TypeScript writes no `earful.report.received` log record either: logging stays with your `logger`.

## Turning it on (Java)

With the OpenTelemetry Java agent, or an SDK registered as `GlobalOpenTelemetry`, there is nothing to
do: the spans come from the tracer `"Earful"` (`EarfulTelemetry.NAME`) and the instruments from the
meter of the same name. Spring Boot uses your application's `OpenTelemetry` bean when there is one
(Spring Boot's own OpenTelemetry support defines it). Without Spring, hand your instance to each
builder:

```java
FeedbackService service = FeedbackService.builder(store).openTelemetry(openTelemetry).build();
TriageServlet triage = TriageServlet.builder(store).token(token).openTelemetry(openTelemetry).build();
EventRelay relay = EventRelay.builder(store, publishers, options).openTelemetry(openTelemetry).build();
```

Without one, Earful reads `GlobalOpenTelemetry` each time it emits (with `getOrNoop`, so it never
pins the global to the no-op before your SDK registers); the relay registers its gauges once, when
it is built. Report events carry the trace they were written in: `EventingStore.wrap(store,
publishers, options)` and Spring Boot read it from the current span, and the longer `wrap` takes
`EarfulTelemetry::currentTraceContext` (or your own supplier). Java writes no
`earful.report.received` log record: logging stays with `System.Logger` (`dev.earful`).

## Spans

One trace per report, as a child of the request that submitted it:

| Span | Kind | Attributes |
|---|---|---|
| `earful.report.submit` | internal | `earful.report.id`, `earful.report.short_ref`, `earful.report.category`, `url.path`, `earful.report.files` (kept after sanitising), `earful.report.outcome` (`accepted` or `refused`) |
| `earful.attachments.process` | internal | `earful.attachments.kept` |
| `earful.files.save` | internal | error status when the file store failed (the report is kept without its files) |
| `earful.store.save` | internal | error status when the report could not be stored |
| `earful.notify` | internal | `earful.notifier`; error status when that notifier failed |
| `earful.event.deliver` | producer | one per delivery of a report event by the relay: `messaging.system` (`earful`), `messaging.operation.type` (`send`), `messaging.destination.name` (the publisher), `messaging.message.id` (the event id), `earful.event.type`, `earful.report.id`; error status when that attempt failed |

A refused report (validation) is `refused`, not an error: it is the visitor's mistake, not yours.

Work done later stays in the report's trace. A queued notification's `earful.notify` keeps the
report's span as its parent, however late the queue sends it. `earful.event.deliver` is a child of
the `traceparent` the event carries ([events.md](events.md#trace-context)), so each delivery, retries
included, sits in the trace of the visitor's request; an event without one starts a trace of its own.

Report events carry the trace they were written in (`traceparent`, [events.md](events.md#trace-context)),
so whatever consumes them can continue the same trace.

`earful mcp` also follows OpenTelemetry's MCP trace-context convention: when a `tools/call` request
includes a valid W3C `traceparent` (and optional `tracestate`) in `params._meta`, it forwards those
headers on the outbound triage HTTP request so triage spans and resulting `report.status_changed`
events join the MCP client's trace. Invalid or all-zero trace contexts are ignored.

On the browser side, opting into `@earful-dev/widget/diagnostics` (`collector.wrapFetcher(fetch, { traceparent: () => ..., sessionId: () => ... })`)
forwards a valid W3C `traceparent` header on `POST /api/feedback` so the server's `earful.report.submit`
span joins the browser's OpenTelemetry trace end-to-end.

## Metrics

| Instrument | Type | Attributes |
|---|---|---|
| `earful.reports` | counter | `earful.report.category` (`bug`, `idea`, `other`; `unknown` for a refused report with any other value, so a stranger cannot mint series), `earful.report.outcome` (`accepted`, `refused`, `spam`: a filled honeypot) |
| `earful.notifications` | counter | `earful.notifier`, `earful.notification.outcome` (`sent`, `failed`) |
| `earful.decisions` | counter | one per decision recorded through the triage API: `earful.report.status` (the status set; `other` for one Earful does not know), `earful.actor.kind` (the part before `:` in the actor, e.g. `agent` for `agent:devbox`, `person`, `release`; `other` for a name without one, `unknown` for no actor) |
| `earful.events.delivered`, `.failed`, `.dead_lettered` | counters | `publisher` (report events, [events.md](events.md)); .NET and Java |
| `earful.events.pending`, `.dead`, `.oldest_pending_age` (s) | gauges | `publisher`; .NET and Java, as of the relay's last stats read |

Alert on `earful.events.dead > 0` and on `earful.events.oldest_pending_age` growing: either means a
consumer is not getting your reports.

## Logs

.NET writes one record per stored report: event `earful.report.received` (event id 1001), level Information, with
`ReportId`, `ShortRef`, `Category`, `Page`, `Files` and `ReplyPossible`; TypeScript and Java write none.
Failures (a file store, a notifier, a dispatch) are warnings with the report id, as before.

## Contributing

Names follow OpenTelemetry's conventions: lowercase, dot-separated, `earful.` for Earful's own
attributes, standard ones (`url.path`) where they exist. A new span or instrument needs a test in
every language, `dotnet/tests/Earful.Tests/TelemetryTests.cs` (an `ActivityListener` and a
`MeterListener` see everything Earful emits), `packages/core/test/telemetry.test.ts` (in-memory
span and metric exporters) and the Java `*TelemetryTest` classes (`TelemetryCapture`, an SDK of the
test's own with in-memory exporters), and a row here. In TypeScript, wrap a step in `inSpan` from
`packages/core/src/telemetry.ts`, which ends the span however the step finishes. Keep anything a visitor typed out of attributes, and keep
attribute values from a fixed set wherever they become metric dimensions.
