// OpenTelemetry from @earful-dev/core itself, the same names as .NET (docs/telemetry.md): spans from the
// tracer "Earful", metrics on the meter "Earful", through @opentelemetry/api only (a peer dependency,
// a no-op without an SDK). The SDK is registered AFTER the service module is imported, as in an app
// that sets up OpenTelemetry late: instruments must be created lazily, or they stay no-ops forever.
import { context, metrics, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFeedbackService, createTriageHandler, inlineDispatcher, TELEMETRY_NAME } from "../src/index.js";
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
  return createFeedbackService({
    store: new MemoryFeedbackStore(),
    files: new MemoryFileStore(),
    notifiers,
    dispatcher: inlineDispatcher,
    appName: "Acme",
  });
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
    const result = await service().submit({
      category: "bug",
      message: "Checkout fails",
      contactEmail: "me@example.com",
      page: "/checkout?step=2",
      files: [png()],
    });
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
    expect(
      reports.some((p) => p.attributes["earful.report.outcome"] === "refused" && p.attributes["earful.report.category"] === "unknown"),
    ).toBe(true);
  });

  it("counts reports by category and outcome, and notifications by notifier and outcome; a failed notifier's span is an error", async () => {
    await service([recording, failing]).submit({ category: "idea", message: "Dark mode" });
    const reports = await counts("earful.reports");
    expect(
      reports.some((p) => p.attributes["earful.report.category"] === "idea" && p.attributes["earful.report.outcome"] === "accepted"),
    ).toBe(true);
    const sent = await counts("earful.notifications");
    expect(
      sent.some((p) => p.attributes["earful.notifier"] === "recording" && p.attributes["earful.notification.outcome"] === "sent"),
    ).toBe(true);
    expect(
      sent.some((p) => p.attributes["earful.notifier"] === "failing" && p.attributes["earful.notification.outcome"] === "failed"),
    ).toBe(true);
    const failed = named("earful.notify").find((s) => s.attributes["earful.notifier"] === "failing");
    expect(failed?.status.code).toBe(2); // SpanStatusCode.ERROR
  });

  it("each step's span covers its step only", async () => {
    // Every later step takes 20 ms, so a span left open over the rest of the method would overrun
    // the next one's start by 20 ms or more. The SDK stamps starts to the millisecond and ends finer,
    // so neighbours may seem to overlap by under 1 ms: that is the clock, not the span.
    const slow = () => new Promise<void>((r) => setTimeout(r, 20));
    const files = new MemoryFileStore();
    const save = files.save.bind(files);
    files.save = async (id, f) => {
      await slow();
      return save(id, f);
    };
    const store = new MemoryFeedbackStore();
    const keep = store.save.bind(store);
    store.save = async (report) => {
      await slow();
      return keep(report);
    };
    const notifier: Notifier = { name: "slow", notify: slow };
    await createFeedbackService({ store, files, notifiers: [notifier], dispatcher: inlineDispatcher }).submit({
      message: "m",
      files: [png()],
    });

    const ns = (t: [number, number]) => t[0] * 1e9 + t[1];
    const steps = ["earful.attachments.process", "earful.files.save", "earful.store.save", "earful.notify"].map(one);
    for (let i = 1; i < steps.length; i++) {
      const before = steps[i - 1]!;
      expect(ns(before.endTime), `${before.name} ends before ${steps[i]!.name} starts`).toBeLessThanOrEqual(ns(steps[i]!.startTime) + 1e6);
    }
    expect(ns(steps[3]!.endTime) - ns(steps[3]!.startTime), "a step's span lasts as long as its step").toBeGreaterThanOrEqual(15e6);
  });

  // Decisions, for "how often does the agent act, decline, get overruled": by the status it moved to
  // and the kind of actor (the part before ":" in actor names like agent:devbox or person:alex).
  // Both from fixed sets, so a caller cannot mint series.
  it("counts each decision recorded through the triage API by status and actor kind", async () => {
    const raw = new MemoryFeedbackStore();
    const h = createTriageHandler({ store: raw, tokens: ["agent-token-0123456789"], basePath: "/t" });
    const svc = createFeedbackService({ store: raw, notifiers: [], dispatcher: inlineDispatcher });
    const report = (await svc.submit({ category: "bug", message: "Pay does nothing" })) as { id: string };
    const decide = (body: object) =>
      h(
        new Request(`http://app.test/t/reports/${report.id}/status`, {
          method: "POST",
          headers: { authorization: "Bearer agent-token-0123456789", "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    for (const body of [
      { status: "declined", actor: "agent:devbox", reason: "Out of scope" },
      { status: "new", actor: "person:alex", reason: "Worth another look" },
      { status: "in_progress", actor: "Release Bot 3000" },
      { status: "in_progress" },
    ]) {
      const res = await decide(body);
      expect(res.status, JSON.stringify(body)).toBeLessThan(300);
    }
    const decisions = await counts("earful.decisions");
    const has = (status: string, kind: string) =>
      decisions.some((p) => p.attributes["earful.report.status"] === status && p.attributes["earful.actor.kind"] === kind && p.value >= 1);
    expect(has("declined", "agent")).toBe(true);
    expect(has("new", "person")).toBe(true);
    expect(has("in_progress", "other")).toBe(true); // an actor name without a kind: prefix
    expect(has("in_progress", "unknown")).toBe(true); // no actor at all
  });
});
