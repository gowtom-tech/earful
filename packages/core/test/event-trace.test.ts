// Events carry the trace of the work that produced them (CloudEvents' distributed tracing extension,
// docs/events.md): a consumer, such as an agent working the report, joins the visitor's trace instead
// of starting a disconnected one. Captured from the active OpenTelemetry context when the outbox row
// is written; nothing without an SDK or outside a span.

import { report } from "@earful/test-support";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFeedbackService, inlineDispatcher, REPORT_CREATED, REPORT_STATUS_CHANGED } from "../src/index.js";
import { withEvents } from "../src/outbox.js";
import { MemoryFeedbackStore, RecordingPublisher } from "../src/testing.js";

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
});
