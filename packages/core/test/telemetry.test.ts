// OpenTelemetry from @earful/core itself, the same names as .NET (docs/telemetry.md): spans from the
// tracer "Earful", metrics on the meter "Earful", through @opentelemetry/api only (a peer dependency,
// a no-op without an SDK). The SDK is registered AFTER the service module is imported, as in an app
// that sets up OpenTelemetry late: instruments must be created lazily, or they stay no-ops forever.
import { context, metrics, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFeedbackService, inlineDispatcher, TELEMETRY_NAME } from "../src/index.js";
import { MemoryFeedbackStore, MemoryFileStore, sampleFile } from "../src/testing.js";
import type { Notifier } from "../src/types.js";

const spans = new InMemorySpanExporter();
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  context.setGlobalContextManager(contextManager.enable());
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] }));
  metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
});
afterAll(() => {
  trace.disable();
  metrics.disable();
  context.disable();
});
beforeEach(() => spans.reset());

const png = () => sampleFile("png");

const recording: Notifier = { name: "recording", notify: async () => {} };
const failing: Notifier = {
  name: "failing",
  notify: async () => {
    throw new Error("down");
  },
};

function service(notifiers: Notifier[] = [recording]) {
  return createFeedbackService({ store: new MemoryFeedbackStore(), files: new MemoryFileStore(), notifiers, dispatcher: inlineDispatcher, appName: "Acme" });
}

const named = (name: string): ReadableSpan[] => spans.getFinishedSpans().filter((s) => s.name === name);
const one = (name: string): ReadableSpan => {
  const found = named(name);
  expect(found, name).toHaveLength(1);
  return found[0]!;
};
const parentOf = (s: ReadableSpan) => s.parentSpanContext?.spanId;

async function counts(name: string) {
  await reader.forceFlush();
  const all = metricExporter.getMetrics().flatMap((r) => r.scopeMetrics.flatMap((sm) => sm.metrics));
  const metric = all.filter((m) => m.descriptor.name === name).at(-1);
  return (metric?.dataPoints ?? []).map((p) => ({ value: p.value as number, attributes: p.attributes }));
}

describe("telemetry", () => {
  it("uses the names apps listen to", () => {
    expect(TELEMETRY_NAME).toBe("Earful");
  });

  it("makes one span per report with a child per step, and never the email or the message", async () => {
    const result = await service().submit({ category: "bug", message: "Checkout fails", contactEmail: "me@example.com", page: "/checkout?step=2", files: [png()] });
    expect(result.ok).toBe(true);
    const id = (result as { id: string }).id;

    const root = one("earful.report.submit");
    expect(root.attributes).toMatchObject({
      "earful.report.id": id,
      "earful.report.short_ref": id.replaceAll("-", "").slice(0, 8),
      "earful.report.category": "bug",
      "url.path": "/checkout",
      "earful.report.files": 1,
      "earful.report.outcome": "accepted",
    });
    for (const step of ["earful.attachments.process", "earful.files.save", "earful.store.save", "earful.notify"]) {
      expect(parentOf(one(step)), step).toBe(root.spanContext().spanId);
    }
    expect(one("earful.notify").attributes["earful.notifier"]).toBe("recording");
    const text = JSON.stringify(spans.getFinishedSpans().map((s) => s.attributes));
    expect(text).not.toContain("me@example.com");
    expect(text).not.toContain("Checkout fails");
  });

  it("records a refused report as refused, not as an error, with a known category or unknown", async () => {
    await service().submit({ category: `spam-${crypto.randomUUID()}`, message: "" });
    const root = one("earful.report.submit");
    expect(root.attributes["earful.report.outcome"]).toBe("refused");
    expect(root.status.code).not.toBe(2); // SpanStatusCode.ERROR
    const reports = await counts("earful.reports");
    expect(reports.some((p) => p.attributes["earful.report.outcome"] === "refused" && p.attributes["earful.report.category"] === "unknown")).toBe(true);
  });

  it("counts reports by category and outcome, and notifications by notifier and outcome; a failed notifier's span is an error", async () => {
    await service([recording, failing]).submit({ category: "idea", message: "Dark mode" });
    const reports = await counts("earful.reports");
    expect(reports.some((p) => p.attributes["earful.report.category"] === "idea" && p.attributes["earful.report.outcome"] === "accepted")).toBe(true);
    const sent = await counts("earful.notifications");
    expect(sent.some((p) => p.attributes["earful.notifier"] === "recording" && p.attributes["earful.notification.outcome"] === "sent")).toBe(true);
    expect(sent.some((p) => p.attributes["earful.notifier"] === "failing" && p.attributes["earful.notification.outcome"] === "failed")).toBe(true);
    const failed = named("earful.notify").find((s) => s.attributes["earful.notifier"] === "failing");
    expect(failed?.status.code).toBe(2); // SpanStatusCode.ERROR
  });

  it("each step's span covers its step only", async () => {
    await service().submit({ message: "m", files: [png()] });
    const steps = ["earful.attachments.process", "earful.files.save", "earful.store.save", "earful.notify"].map(one);
    for (let i = 1; i < steps.length; i++) {
      const before = steps[i - 1]!;
      const end = before.endTime[0] * 1e9 + before.endTime[1];
      const start = steps[i]!.startTime[0] * 1e9 + steps[i]!.startTime[1];
      expect(end, `${before.name} ends before ${steps[i]!.name} starts`).toBeLessThanOrEqual(start);
    }
  });
});
