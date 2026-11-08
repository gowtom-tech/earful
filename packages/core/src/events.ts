/**
 * Durable report events: CloudEvents 1.0 in structured JSON mode, built the same way, byte for
 * byte, by the TypeScript and .NET implementations (contract/events, docs/events.md).
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import type { FeedbackReport, FeedbackStatus } from "./types.js";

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

/** `data` of `dev.earful.report.status_changed.v1`. @experimental */
export interface ReportStatusChangedData {
  reportId: string;
  shortRef: string;
  previousStatus: FeedbackStatus;
  status: FeedbackStatus;
  resolution: string | null;
  changedAt: string;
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
  data: T extends typeof REPORT_CREATED ? ReportCreatedData : ReportStatusChangedData;
}

/** A status change, as the store saw it when it made it. @experimental */
export interface StatusChange {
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

/** Options that change what an event carries. @experimental */
export interface EventBuildOptions {
  /** The CloudEvents `source`, e.g. "https://shop.example". */
  source: string;
  /** Carry the reply email. Off by default; turn it on per publisher (docs/events.md#privacy). */
  includeContactEmail?: boolean;
}

/** Builds `dev.earful.report.created.v1`. @experimental */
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
  return envelope(REPORT_CREATED, report.id, 1, options.source, report.createdAt, data);
}

/** Builds `dev.earful.report.status_changed.v1`. @experimental */
export function reportStatusChangedEvent(change: StatusChange, options: EventBuildOptions): ReportEvent<typeof REPORT_STATUS_CHANGED> {
  return envelope(REPORT_STATUS_CHANGED, change.reportId, change.sequence, options.source, change.changedAt, {
    reportId: change.reportId,
    shortRef: shortRefOf(change.reportId),
    previousStatus: change.previousStatus,
    status: change.status,
    resolution: change.resolution,
    changedAt: iso(change.changedAt),
  });
}

function envelope<T extends ReportEventType>(
  type: T,
  reportId: string,
  sequence: number,
  source: string,
  time: Date,
  data: ReportEvent<T>["data"],
): ReportEvent<T> {
  if (!source) throw new Error("earful events need a source, e.g. the site's https URL.");
  return {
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
  return JSON.stringify({
    specversion: e.specversion,
    id: e.id,
    source: e.source,
    type: e.type,
    subject: e.subject,
    time: e.time,
    datacontenttype: e.datacontenttype,
    dataschema: e.dataschema,
    data,
  });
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

const statusData = (d: ReportStatusChangedData): ReportStatusChangedData => ({
  reportId: d.reportId,
  shortRef: d.shortRef,
  previousStatus: d.previousStatus,
  status: d.status,
  resolution: d.resolution,
  changedAt: d.changedAt,
});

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
