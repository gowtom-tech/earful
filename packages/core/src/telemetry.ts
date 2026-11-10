// Earful's own OpenTelemetry signals, the same names as .NET (docs/telemetry.md), through
// @opentelemetry/api only: a peer dependency that is a no-op until the app registers an SDK.

import { context, isSpanContextValid, metrics, type Span, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { EventTraceContext } from "./events.js";

/** The tracer and meter name apps listen to: `"Earful"`. */
export const TELEMETRY_NAME = "Earful";

/** The categories that may become a metric dimension; anything else is `unknown`, so a stranger cannot mint series. */
const KNOWN_CATEGORIES = new Set(["bug", "idea", "other"]);

export const categoryDimension = (category: unknown): string =>
  typeof category === "string" && KNOWN_CATEGORIES.has(category.trim().toLowerCase()) ? category.trim().toLowerCase() : "unknown";

/** Marks a span as failed. The error's text only: never anything a visitor typed. */
export function markFailed(span: Span, error: unknown): void {
  span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
}

/**
 * Runs `fn` in a child span of the active one, ending it however `fn` finishes; a throw marks it
 * failed and is rethrown. The tracer is looked up on every call, not at import, so an app that
 * registers its SDK after importing Earful still gets the spans.
 */
export async function inSpan<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
  const span = trace.getTracer(TELEMETRY_NAME).startSpan(name, { kind: SpanKind.INTERNAL });
  try {
    return await context.with(trace.setSpan(context.active(), span), () => fn(span));
  } catch (error) {
    markFailed(span, error);
    throw error;
  } finally {
    span.end();
  }
}

// Instruments are created per call for the same reason as the tracer; the SDK hands back the
// instrument it already has for an identical name and description.
export function countReport(category: string, outcome: "accepted" | "refused"): void {
  metrics
    .getMeter(TELEMETRY_NAME)
    .createCounter("earful.reports", { unit: "{report}", description: "Reports submitted, by category and outcome (accepted, refused)." })
    .add(1, { "earful.report.category": categoryDimension(category), "earful.report.outcome": outcome });
}

export function countNotification(notifier: string, outcome: "sent" | "failed"): void {
  metrics
    .getMeter(TELEMETRY_NAME)
    .createCounter("earful.notifications", {
      unit: "{notification}",
      description: "Notifier deliveries, by notifier and outcome (sent, failed).",
    })
    .add(1, { "earful.notifier": notifier, "earful.notification.outcome": outcome });
}

/** The W3C trace context of the active span, for an event's CloudEvents tracing attributes; none outside a span. */
export function currentTraceContext(): EventTraceContext | undefined {
  const span = trace.getActiveSpan();
  if (!span) return undefined;
  const ctx = span.spanContext();
  if (!isSpanContextValid(ctx)) return undefined;
  const traceparent = `00-${ctx.traceId}-${ctx.spanId}-${(ctx.traceFlags & 0xff).toString(16).padStart(2, "0")}`;
  const tracestate = ctx.traceState?.serialize();
  return {
    traceparent,
    tracestate: tracestate || undefined,
  };
}
