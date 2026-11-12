// Earful's own OpenTelemetry signals, the same names as .NET (docs/telemetry.md), through
// @opentelemetry/api only: a peer dependency that is a no-op until the app registers an SDK.

import {
  type Context,
  context,
  isSpanContextValid,
  metrics,
  ROOT_CONTEXT,
  type Span,
  type SpanAttributes,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import type { EventTraceContext } from "./events.js";
import { trimSpace } from "./text.js";

/** The tracer and meter name apps listen to: `"Earful"`. */
export const TELEMETRY_NAME = "Earful";

/** The categories that may become a metric dimension; anything else is `unknown`, so a stranger cannot mint series. */
const KNOWN_CATEGORIES = new Set(["bug", "idea", "other"]);

export const categoryDimension = (category: unknown): string => {
  if (typeof category !== "string") return "unknown";
  const trimmed = trimSpace(category).toLowerCase();
  return KNOWN_CATEGORIES.has(trimmed) ? trimmed : "unknown";
};

/** Marks a span as failed. The error's text only: never anything a visitor typed. */
export function markFailed(span: Span, error: unknown): void {
  span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
}

/**
 * Runs `fn` in a child span of the active one, ending it however `fn` finishes; a throw marks it
 * failed and is rethrown. The tracer is looked up on every call, not at import, so an app that
 * registers its SDK after importing Earful still gets the spans.
 */
export async function inSpan<T>(
  name: string,
  fn: (span: Span) => Promise<T>,
  options: { kind?: SpanKind; parent?: Context; attributes?: SpanAttributes } = {},
): Promise<T> {
  const parent = options.parent ?? context.active();
  const span = trace
    .getTracer(TELEMETRY_NAME)
    .startSpan(name, { kind: options.kind ?? SpanKind.INTERNAL, attributes: options.attributes }, parent);
  try {
    return await context.with(trace.setSpan(parent, span), () => fn(span));
  } catch (error) {
    markFailed(span, error);
    throw error;
  } finally {
    span.end();
  }
}

// Instruments are created per call for the same reason as the tracer; the SDK hands back the
// instrument it already has for an identical name and description.
export function countReport(category: string, outcome: "accepted" | "refused" | "spam"): void {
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

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/**
 * The trace an event carries (its CloudEvents `traceparent`), as a parent for work done later; the
 * root context when it has none, so that work never joins whatever trace happens to be active.
 */
export function eventContext(payload: string): Context {
  try {
    const event = JSON.parse(payload) as { traceparent?: unknown };
    const match = typeof event.traceparent === "string" ? TRACEPARENT.exec(event.traceparent) : null;
    if (match) {
      const spanContext = { traceId: match[1]!, spanId: match[2]!, traceFlags: Number.parseInt(match[3]!, 16), isRemote: true };
      if (isSpanContextValid(spanContext)) return trace.setSpanContext(ROOT_CONTEXT, spanContext);
    }
  } catch {
    // Not JSON: an event type of someone else's, delivered in a trace of its own.
  }
  return ROOT_CONTEXT;
}

const STATUSES = new Set(["new", "in_progress", "addressed", "declined", "dismissed"]);

/** The kind of actor, from names like agent:devbox or person:alex: a short lowercase word, else other. */
export const actorKind = (actor: string | undefined): string =>
  actor === undefined ? "unknown" : (/^([a-z]{1,20}):/.exec(actor)?.[1] ?? "other");

/** A decision recorded through the triage API: the status it moved to and who, by kind. */
export function countDecision(status: string, actor: string | undefined): void {
  metrics
    .getMeter(TELEMETRY_NAME)
    .createCounter("earful.decisions", {
      unit: "{decision}",
      description: "Decisions recorded through the triage API, by the status they set and the kind of actor.",
    })
    .add(1, { "earful.report.status": STATUSES.has(status) ? status : "other", "earful.actor.kind": actorKind(actor) });
}
