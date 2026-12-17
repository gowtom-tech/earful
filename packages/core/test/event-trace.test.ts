// Events carry the trace of the work that produced them (CloudEvents' distributed tracing extension,
// docs/events.md): a consumer, such as an agent working the report, joins the visitor's trace instead
// of starting a disconnected one. Captured from the active OpenTelemetry context when the outbox row
// is written; nothing without an SDK or outside a span.

import { report } from "@earful-dev/test-support";
import { context, ROOT_CONTEXT, SpanKind, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFeedbackService, type Dispatcher, inlineDispatcher, REPORT_CREATED, REPORT_STATUS_CHANGED } from "../src/index.js";
import { withEvents } from "../src/outbox.js";
import { relayOnce } from "../src/relay.js";
import { MemoryFeedbackStore, RecordingNotifier, RecordingPublisher } from "../src/testing.js";

const spans = new InMemorySpanExporter();
const source = "https://shop.example";
const publishers = [new RecordingPublisher("hook")];

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }));
});
afterAll(() => {
  trace.disable();
  context.disable();
});

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;
const payloads = (raw: MemoryFeedbackStore, type: string) =>
  [...raw.outbox.values()].filter((d) => d.type === type).map((d) => JSON.parse(d.payload));

describe("trace context on events", () => {
  it("a created event carries the traceparent of the span it was written in", async () => {
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers });
    const span = trace.getTracer("test").startSpan("request");
    await context.with(trace.setSpan(context.active(), span), () => store.save(report()));
    span.end();
    const [event] = payloads(raw, REPORT_CREATED);
    const { traceId, spanId } = span.spanContext();
    expect(event.traceparent).toBe(`00-${traceId}-${spanId}-01`);
    expect(event).not.toHaveProperty("tracestate");
  });

  it("a status change carries the trace of the request that made it, so a triage call joins the loop", async () => {
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers });
    const r = report();
    await store.save(r);
    const span = trace.getTracer("test").startSpan("triage");
    await context.with(trace.setSpan(context.active(), span), () => store.setStatus(r.id, "declined", null, { actor: "agent:bot" }));
    span.end();
    const [event] = payloads(raw, REPORT_STATUS_CHANGED);
    expect(event.traceparent).toBe(`00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`);
  });

  it("outside any span an event has no trace context", async () => {
    const raw = new MemoryFeedbackStore();
    await withEvents(raw, { source, publishers }).save(report());
    const [event] = payloads(raw, REPORT_CREATED);
    expect(event).not.toHaveProperty("traceparent");
    expect(event).not.toHaveProperty("tracestate");
  });

  it("a submitted report's event is in the same trace as its earful.report.submit span", async () => {
    spans.reset();
    const raw = new MemoryFeedbackStore();
    const service = createFeedbackService({ store: withEvents(raw, { source, publishers }), notifiers: [], dispatcher: inlineDispatcher });
    const result = await service.submit({ category: "bug", message: "Pay does nothing" });
    expect(result.ok).toBe(true);
    const submit = spans.getFinishedSpans().find((s) => s.name === "earful.report.submit");
    const [event] = payloads(raw, REPORT_CREATED);
    expect(event.traceparent).toMatch(TRACEPARENT);
    expect(TRACEPARENT.exec(event.traceparent)?.[1]).toBe(submit?.spanContext().traceId);
  });

  // The work that happens later, in the background, stays in the report's trace: a queued notification,
  // and the relay's delivery of each event (a PRODUCER span, a child of the traceparent it carries).
  it("a notification a queue sends later is still a child of the report's span", async () => {
    spans.reset();
    const pending: (() => Promise<void>)[] = [];
    const deferred: Dispatcher = { dispatch: (n, deliver) => void pending.push(() => deliver(n)) };
    const service = createFeedbackService({ store: new MemoryFeedbackStore(), notifiers: [new RecordingNotifier()], dispatcher: deferred });
    await service.submit({ category: "bug", message: "Pay does nothing" });
    await context.with(ROOT_CONTEXT, async () => {
      expect(trace.getActiveSpan()).toBeUndefined(); // as a background worker
      for (const run of pending) await run();
    });
    const submit = spans.getFinishedSpans().find((s) => s.name === "earful.report.submit");
    const notify = spans.getFinishedSpans().find((s) => s.name === "earful.notify");
    expect(notify?.spanContext().traceId).toBe(submit?.spanContext().traceId);
    expect(notify?.parentSpanContext?.spanId).toBe(submit?.spanContext().spanId);
  });

  it("the relay delivers each event as a PRODUCER span in the trace it carries", async () => {
    spans.reset();
    const hook = new RecordingPublisher("hook");
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers: [hook] });
    const r = report();
    const request = trace.getTracer("test").startSpan("request");
    await context.with(trace.setSpan(context.active(), request), () => store.save(r));
    request.end();

    expect((await relayOnce({ store, publishers: [hook] })).hook).toMatchObject({ delivered: 1 });

    const deliver = spans.getFinishedSpans().find((s) => s.name === "earful.event.deliver");
    expect(deliver?.kind).toBe(SpanKind.PRODUCER);
    expect(deliver?.spanContext().traceId).toBe(request.spanContext().traceId);
    expect(deliver?.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
    expect(deliver?.attributes).toMatchObject({
      "messaging.system": "earful",
      "messaging.operation.type": "send",
      "messaging.destination.name": "hook",
      "messaging.message.id": `${r.id}:${REPORT_CREATED}:1`,
      "earful.event.type": REPORT_CREATED,
      "earful.report.id": r.id,
    });
    expect(deliver?.status.code).not.toBe(2); // SpanStatusCode.ERROR
  });

  it("a failed delivery is an error span; an untraced event's delivery starts a trace of its own", async () => {
    spans.reset();
    const hook = new RecordingPublisher("hook");
    hook.down = true;
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers: [hook] });
    await store.save(report()); // outside any span: no trace on the event
    const ambient = trace.getTracer("test").startSpan("timer");
    await context.with(trace.setSpan(context.active(), ambient), () => relayOnce({ store, publishers: [hook] }));
    ambient.end();
    const deliver = spans.getFinishedSpans().find((s) => s.name === "earful.event.deliver");
    expect(deliver?.status.code).toBe(2); // SpanStatusCode.ERROR
    expect(deliver?.parentSpanContext).toBeUndefined();
    expect(deliver?.spanContext().traceId).not.toBe(ambient.spanContext().traceId);
  });
});
