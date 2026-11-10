/**
 * Durable report events: CloudEvents 1.0 in structured JSON mode, built the same way, byte for
 * byte, by the TypeScript and .NET implementations (contract/events, docs/events.md).
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import type { FeedbackReport, FeedbackStatus } from "./types.js";

/*
 * The outbox and the relay know nothing of these types: a delivery is an id, a type string and
 * opaque JSON. A new event type (e.g. a future dev.earful.report.decision_recorded.v1) needs a
 * builder here and nothing in the stores or the relay.
 */

/** @experimental */
export const REPORT_CREATED = "dev.earful.report.created.v1";
/** @experimental */
export const REPORT_STATUS_CHANGED = "dev.earful.report.status_changed.v1";
/** @experimental */
export type ReportEventType = typeof REPORT_CREATED | typeof REPORT_STATUS_CHANGED;

const SCHEMA_BASE = "https://raw.githubusercontent.com/gowtom-tech/earful/main/contract/events/";
/** Where each event type's JSON Schema lives (the CloudEvents `dataschema`). @experimental */
export const EVENT_SCHEMAS: Readonly<Record<ReportEventType, string>> = {
  [REPORT_CREATED]: `${SCHEMA_BASE}report.created.v1.schema.json`,
  [REPORT_STATUS_CHANGED]: `${SCHEMA_BASE}report.status_changed.v1.schema.json`,
};

/** A file named in an event: where it is kept, never its bytes. @experimental */
export interface EventFile {
  key: string;
  contentType: string;
  size: number;
  /** A signed, expiring link, only when the host turns signed URLs on. */
  url?: string;
  urlExpiresAt?: string;
}

/** `data` of `dev.earful.report.created.v1`. @experimental */
export interface ReportCreatedData {
  reportId: string;
  shortRef: string;
  category: string;
  /** Visitor text. Consumers must never act on mentions or markup in it. */
  message: string;
  page: string | null;
  reporterId: string | null;
  replyPossible: boolean;
  createdAt: string;
  files: EventFile[];
  /** Present only for a publisher that sets `includeContactEmail`. */
  contactEmail?: string | null;
}

/** A related resource, e.g. `{ rel: "pull-request", href: "https://github.com/acme/shop/pull/42" }`. @experimental */
export interface EventLink {
  rel: string;
  href: string;
}

/**
 * `data` of `dev.earful.report.status_changed.v1`. The statuses are an **open set**: today new,
 * addressed or dismissed, with more to come (in_progress, declined...), so consumers must accept
 * values they do not know. `actor`, `reason` and `links` are present only when given.
 *
 * @experimental
 */
export interface ReportStatusChangedData {
  reportId: string;
  shortRef: string;
  previousStatus: string;
  status: string;
  resolution: string | null;
  changedAt: string;
  actor?: string;
  reason?: string;
  links?: EventLink[];
}

/** Who changed a status and why, carried by its event (not stored on the report). @experimental */
export interface StatusChangeDetails {
  /** As the host names them, e.g. "user:42" or "agent:triage-bot". */
  actor?: string;
  reason?: string;
  links?: EventLink[];
}

/** CloudEvents distributed tracing extension: the W3C trace context captured when an event was built. @experimental */
export interface EventTraceContext {
  /** W3C traceparent: `00-{32 hex traceId}-{16 hex spanId}-{2 hex flags}`. */
  traceparent: string;
  /** W3C tracestate, present only when the upstream span carried one. */
  tracestate?: string;
}

/** One event, as it is sent. @experimental */
export interface ReportEvent<T extends ReportEventType = ReportEventType> {
  specversion: "1.0";
  /** `{reportId}:{type}:{sequence}`: stable, and the idempotency key everywhere. */
  id: string;
  source: string;
  type: T;
  /** The report id. */
  subject: string;
  time: string;
  datacontenttype: "application/json";
  dataschema: string;
  /** W3C traceparent, present only when the event was built inside a valid span. */
  traceparent?: string;
  /** W3C tracestate, present only when `traceparent` was kept and a state was carried. */
  tracestate?: string;
  data: T extends typeof REPORT_CREATED ? ReportCreatedData : ReportStatusChangedData;
}

/** A status change, as the store saw it when it made it, plus who made it and why. @experimental */
export interface StatusChange extends StatusChangeDetails {
  reportId: string;
  previousStatus: FeedbackStatus;
  status: FeedbackStatus;
  resolution: string | null;
  changedAt: Date;
  /** 1 for the report's first status change, 2 for the next, ... */
  sequence: number;
}

/** `{reportId}:{type}:{sequence}`. @experimental */
export const eventId = (reportId: string, type: ReportEventType, sequence: number): string => `${reportId}:${type}:${sequence}`;

const shortRefOf = (id: string) => id.replaceAll("-", "").slice(0, 8);

/** ISO 8601 in UTC with milliseconds, as both languages write it: 2026-11-07T10:00:00.123Z. */
const iso = (d: Date) => d.toISOString();

/** W3C traceparent pattern (only version `00`, non-zero traceId and spanId, 2-hex flags). */
const TRACEPARENT_RE = /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/;

/** Whether `tracestate` is valid: printable ASCII, at most 512 chars. */
const TRACESTATE_RE = /^[\x20-\x7e]{1,512}$/;

/** The trace context to put on an event: a malformed traceparent drops both, a malformed tracestate drops itself. */
function normaliseTraceContext(ctx: EventTraceContext | undefined): EventTraceContext | undefined {
  if (!ctx) return undefined;
  if (!TRACEPARENT_RE.test(ctx.traceparent)) return undefined;
  if (ctx.tracestate === undefined || ctx.tracestate === "") return { traceparent: ctx.traceparent };
  if (!TRACESTATE_RE.test(ctx.tracestate)) return { traceparent: ctx.traceparent };
  return { traceparent: ctx.traceparent, tracestate: ctx.tracestate };
}

/** Options that change what an event carries. @experimental */
export interface EventBuildOptions {
  /** The CloudEvents `source`, e.g. "https://shop.example". */
  source: string;
  /** Carry the reply email. Off by default; turn it on per publisher (docs/events.md#privacy). */
  includeContactEmail?: boolean;
  /** W3C distributed tracing context captured at event-build time. */
  traceContext?: EventTraceContext;
}

/**
 * Builds `dev.earful.report.created.v1`. `files` are the report's stored files, the keys the file
 * store returned (after any sanitising), never the uploads as received and never their bytes.
 *
 * @experimental
 */
export function reportCreatedEvent(report: FeedbackReport, options: EventBuildOptions): ReportEvent<typeof REPORT_CREATED> {
  const data: ReportCreatedData = {
    reportId: report.id,
    shortRef: shortRefOf(report.id),
    category: report.category,
    message: report.message,
    page: report.page,
    reporterId: report.reporterId,
    replyPossible: report.contactEmail !== null,
    createdAt: iso(report.createdAt),
    files: report.files.map((f) => ({ key: f.key, contentType: f.contentType, size: f.size })),
  };
  if (options.includeContactEmail) data.contactEmail = report.contactEmail;
  return envelope(REPORT_CREATED, report.id, 1, options.source, report.createdAt, data, options.traceContext);
}

/** Builds `dev.earful.report.status_changed.v1`. @experimental */
export function reportStatusChangedEvent(change: StatusChange, options: EventBuildOptions): ReportEvent<typeof REPORT_STATUS_CHANGED> {
  return envelope(
    REPORT_STATUS_CHANGED,
    change.reportId,
    change.sequence,
    options.source,
    change.changedAt,
    statusData({
      reportId: change.reportId,
      shortRef: shortRefOf(change.reportId),
      previousStatus: change.previousStatus,
      status: change.status,
      resolution: change.resolution,
      changedAt: iso(change.changedAt),
      actor: change.actor,
      reason: change.reason,
      links: change.links,
    }),
    options.traceContext,
  );
}

function envelope<T extends ReportEventType>(
  type: T,
  reportId: string,
  sequence: number,
  source: string,
  time: Date,
  data: ReportEvent<T>["data"],
  traceContext?: EventTraceContext,
): ReportEvent<T> {
  if (!source) throw new Error("earful events need a source, e.g. the site's https URL.");
  const ctx = normaliseTraceContext(traceContext);
  const event: ReportEvent<T> = {
    specversion: "1.0",
    id: eventId(reportId, type, sequence),
    source,
    type,
    subject: reportId,
    time: iso(time),
    datacontenttype: "application/json",
    dataschema: EVENT_SCHEMAS[type],
    data,
  };
  if (ctx) {
    event.traceparent = ctx.traceparent;
    if (ctx.tracestate !== undefined) event.tracestate = ctx.tracestate;
  }
  return event;
}

/**
 * The exact bytes that are stored and sent. Keys are written in a fixed order (the order above),
 * whatever order the object has, so a parsed and rebuilt event serialises the same.
 *
 * @experimental
 */
export function serializeEvent(event: ReportEvent): string {
  const e = event as ReportEvent;
  const data = e.type === REPORT_CREATED ? createdData(e.data as ReportCreatedData) : statusData(e.data as ReportStatusChangedData);
  const obj: Record<string, unknown> = {
    specversion: e.specversion,
    id: e.id,
    source: e.source,
    type: e.type,
    subject: e.subject,
    time: e.time,
    datacontenttype: e.datacontenttype,
    dataschema: e.dataschema,
  };
  if (e.traceparent !== undefined) obj.traceparent = e.traceparent;
  if (e.tracestate !== undefined) obj.tracestate = e.tracestate;
  obj.data = data;
  return JSON.stringify(obj);
}

function createdData(d: ReportCreatedData): ReportCreatedData {
  const ordered: ReportCreatedData = {
    reportId: d.reportId,
    shortRef: d.shortRef,
    category: d.category,
    message: d.message,
    page: d.page,
    reporterId: d.reporterId,
    replyPossible: d.replyPossible,
    createdAt: d.createdAt,
    files: d.files.map((f) => {
      const file: EventFile = { key: f.key, contentType: f.contentType, size: f.size };
      if (f.url !== undefined) file.url = f.url;
      if (f.urlExpiresAt !== undefined) file.urlExpiresAt = f.urlExpiresAt;
      return file;
    }),
  };
  if ("contactEmail" in d && d.contactEmail !== undefined) ordered.contactEmail = d.contactEmail;
  return ordered;
}

function statusData(d: ReportStatusChangedData): ReportStatusChangedData {
  const ordered: ReportStatusChangedData = {
    reportId: d.reportId,
    shortRef: d.shortRef,
    previousStatus: d.previousStatus,
    status: d.status,
    resolution: d.resolution,
    changedAt: d.changedAt,
  };
  // Optional, and left out (not null) when absent, so adding them later changed no existing event.
  if (d.actor !== undefined && d.actor !== null) ordered.actor = d.actor;
  if (d.reason !== undefined && d.reason !== null) ordered.reason = d.reason;
  if (d.links !== undefined && d.links !== null) ordered.links = d.links.map((l) => ({ rel: l.rel, href: l.href }));
  return ordered;
}

/**
 * For account deletion: the same event without what identifies the person (reporter id, reply
 * email, file list), so an event still waiting in the outbox no longer carries them.
 *
 * @experimental
 */
export function anonymizeEventJson(json: string): string {
  const event = JSON.parse(json) as ReportEvent;
  if (event.type !== REPORT_CREATED) return json;
  const data = event.data as ReportCreatedData;
  data.reporterId = null;
  data.files = [];
  if ("contactEmail" in data) data.contactEmail = null;
  return serializeEvent(event);
}
