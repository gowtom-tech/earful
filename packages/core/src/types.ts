/**
 * The extension points. A storage or notification adapter implements one of these small
 * interfaces and nothing else; see docs/adapters.md.
 */
import type { StatusChange, StatusChangeDetails } from "./events.js";
import type { Limits } from "./rules.js";
import type { FileKind } from "./sniff.js";

export type FeedbackStatus = "new" | "in_progress" | "declined" | "addressed" | "dismissed";

/** A file kept in private storage, as recorded on the report. */
export interface StoredFile {
  /** Where the file store put it, e.g. "3f2b.../1.png". Server-chosen, never the visitor's name. */
  key: string;
  contentType: string;
  size: number;
}

/** One report: the record. Notifications are only pings about it. */
export interface FeedbackReport {
  /** A random UUID, chosen by the server. */
  id: string;
  category: string;
  message: string;
  /** Optional reply address. Stored here, never given to a notifier. */
  contactEmail: string | null;
  /** The path the visitor was on, without query or fragment. */
  page: string | null;
  /** The host's own user id, when the host supplies one (see `identify`). Never from the client. */
  reporterId: string | null;
  /** Only stored when the host turns `storeUserAgent` on. */
  userAgent: string | null;
  files: StoredFile[];
  status: FeedbackStatus;
  createdAt: Date;
  resolvedAt: Date | null;
  resolution: string | null;
}

/** A file that passed validation, with its type decided from its bytes. */
export interface AcceptedFile {
  /** Zero-based position among the request's `files` parts. */
  index: number;
  kind: FileKind;
  contentType: string;
  /** "png", "jpg", "webm"... */
  extension: string;
  bytes: Uint8Array;
}

/** Keeps reports. `save` must throw if the report was not stored: nothing is notified then. */
export interface FeedbackStore {
  save(report: FeedbackReport): Promise<void>;
}

/** Filters for listing reports during triage. */
export interface ListOptions {
  status?: FeedbackStatus;
  limit?: number;
}

/**
 * Optional extras for reading and triaging reports, and for honouring account deletion.
 * The PostgreSQL and MongoDB stores implement it.
 */
export interface TriageStore extends FeedbackStore {
  /** Newest first. */
  list(options?: ListOptions): Promise<FeedbackReport[]>;
  /** By full id or a unique prefix (the short ref in notifications). Null when none or ambiguous. */
  find(idOrPrefix: string): Promise<FeedbackReport | null>;
  /**
   * `details` (experimental) says who made the change and why; only a store from `withEvents`
   * uses it, to put them on the status_changed event. Other stores ignore it.
   */
  setStatus(id: string, status: FeedbackStatus, resolution?: string | null, details?: StatusChangeDetails): Promise<boolean>;
  /**
   * For account deletion: keeps the reports but removes what identifies the person (reporter id,
   * reply email, user agent, attached files list). Returns the reports' file keys so the caller can
   * delete the files too. Triage fields are kept.
   */
  anonymizeReporter(reporterId: string): Promise<{ reports: number; fileKeys: string[] }>;
}

/** Keeps a report's files privately. */
export interface FileStore {
  /**
   * Stores every file under the report's id and returns what was stored, in order. Throwing is
   * allowed: the report is then kept without its files and the notification says so.
   */
  save(reportId: string, files: readonly AcceptedFile[]): Promise<StoredFile[]>;
  /** Reads a stored file back (triage tools). Optional. */
  read?(key: string): Promise<Uint8Array | null>;
  /** Deletes stored files (account deletion). Optional. */
  delete?(keys: readonly string[]): Promise<void>;
}

/** A file riding along with a notification: our own name ("1.png"), never the visitor's. */
export interface NotificationFile {
  name: string;
  contentType: string;
  bytes: Uint8Array;
  isImage: boolean;
}

/**
 * What a notifier is told about a report. There is deliberately no reply-email field: a notifier
 * cannot leak what it never receives.
 */
export interface FeedbackNotification {
  reportId: string;
  /** The first 8 hex characters of the id: what people quote. */
  shortRef: string;
  /** e.g. "Acme feedback: bug". */
  title: string;
  category: string;
  /** Visitor text. Notifiers must never put it where the chat service acts on mentions. */
  message: string;
  page: string | null;
  /** True when the visitor left a reply email (which stays in the database). */
  replyPossible: boolean;
  /** Present when a host-supplied reporter label was given (e.g. a username). */
  reporterLabel: string | null;
  createdAt: Date;
  files: NotificationFile[];
  /** Why files are missing or only shown here, e.g. "2 could not be stored; shown here only". */
  filesNote: string | null;
}

/** Sends a ping somewhere. Should not throw; if it does, the error is logged and ignored. */
export interface Notifier {
  /** For logs, e.g. "discord". */
  readonly name: string;
  notify(notification: FeedbackNotification, signal?: AbortSignal): Promise<void>;
}

/** Decides whether a request may go ahead. */
export interface RateLimiter {
  /** Takes one token for `key`. When refused, `retryAfterSeconds` says when to try again. */
  take(key: string): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
}

/** Where warnings go. Defaults to the console. */
export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  /** For dangerous settings, withheld files and events given up on. Falls back to `warn` when absent. */
  error?(message: string, data?: Record<string, unknown>): void;
}

/** What a {@link FileSanitizer} is told besides the file. */
export interface SanitizeContext {
  /** The limits in force; they were already checked against the file's headers. */
  limits: Readonly<Limits>;
  signal?: AbortSignal;
}

/**
 * Rewrites a file after the built-in structural sanitizer, e.g. by decoding and re-encoding it
 * (`@earful-dev/sharp`). Must return the same kind of file. Throwing withholds the file (it is neither
 * stored nor forwarded); the report is kept and the notification says so.
 *
 * @experimental
 */
export interface FileSanitizer {
  /** For logs, e.g. "sharp". */
  readonly name: string;
  sanitize(file: AcceptedFile, context: SanitizeContext): Promise<AcceptedFile>;
}

/** A scanner's answer. */
export type ScanVerdict = { status: "clean" } | { status: "infected"; signature?: string } | { status: "error"; reason?: string };

/**
 * Scans each file before it is stored or forwarded, e.g. with ClamAV (`@earful-dev/clamav`). Throwing
 * counts as `error`. By default an infected file or a failed scan withholds the file.
 *
 * @experimental
 */
export interface FileScanner {
  /** For logs, e.g. "clamav". */
  readonly name: string;
  scan(file: AcceptedFile, signal?: AbortSignal): Promise<ScanVerdict>;
}

/**
 * How attachments are handled. Safe by default: every file is cut to its format's end, stripped of
 * metadata and checked against the dimension limits, then passed through any sanitizers and the
 * scanner. Settings named `dangerously*` weaken that, and log an error at startup saying how
 * (docs/attachment-security.md).
 *
 * @experimental
 */
export interface AttachmentOptions {
  /** Accept one video per report. Default true. */
  allowVideo?: boolean;
  /** Run after the structural sanitizer, in order, e.g. a re-encoder. */
  sanitizers?: readonly FileSanitizer[];
  /** Scan every file; infected or unscannable files are withheld. */
  scanner?: FileScanner;
  /** Time limit for one scan, in milliseconds. Default 30 000. */
  scanTimeoutMs?: number;
  /** Store and forward files exactly as uploaded: EXIF, GPS and appended payloads intact. */
  dangerouslyKeepOriginalFiles?: boolean;
  /** Do not refuse files declaring huge dimensions or too many frames (decompression bombs). */
  dangerouslySkipDimensionLimits?: boolean;
  /** Keep and forward a file when the scanner fails or times out, instead of withholding it. */
  dangerouslyFailOpenOnScanError?: boolean;
  /** Keep the samples of video timed-metadata tracks (GoPro GPMF, Android camm, QuickTime mebx) instead of zeroing them: their GPS stays. */
  dangerouslyAllowMetadataTracks?: boolean;
}

/**
 * An event on its way to one publisher. `json` is the exact CloudEvent to send (sign these bytes);
 * `id` is its stable idempotency key.
 *
 * @experimental
 */
export interface OutboxEvent {
  id: string;
  type: string;
  /** The report id (the CloudEvents `subject`). */
  reportId: string;
  json: string;
}

/**
 * Sends events somewhere durable (a webhook, a queue). Unlike a `Notifier` it **throws** when the
 * event was not accepted, so the relay retries it. Consumers get each event at least once: they
 * must treat `event.id` as an idempotency key.
 *
 * @experimental
 */
export interface EventPublisher {
  /** Stable: deliveries are recorded under it. Renaming a publisher strands its pending events. */
  readonly name: string;
  /** Carry the reply email in this publisher's events. Default false (docs/events.md#privacy). */
  readonly includeContactEmail?: boolean;
  publish(event: OutboxEvent, signal: AbortSignal): Promise<void>;
}

/** One delivery to write: an event for one publisher. @experimental */
export interface OutboxEntry {
  eventId: string;
  publisher: string;
  type: string;
  reportId: string;
  /** The serialised CloudEvent. */
  payload: string;
  createdAt: Date;
}

/** A delivery the relay has leased. @experimental */
export interface ClaimedDelivery extends OutboxEntry {
  /** Attempts so far, counting this one. */
  attempts: number;
  /**
   * This claim's lease token. Outcomes are recorded only under it, so a relay whose lease ran out
   * cannot overwrite what the relay that claimed the delivery next is doing.
   */
  lease: string;
}

/** What is waiting for one publisher. @experimental */
export interface OutboxStats {
  pending: number;
  dead: number;
  /** When the oldest pending delivery was written; null when nothing is pending. */
  oldestPendingAt: Date | null;
}

/** Which dead deliveries to send again. @experimental */
export interface RedriveFilter {
  publisher?: string;
  eventId?: string;
}

/**
 * The transactional outbox: deliveries are written **in the same write** as the report or status
 * change they describe, so an event exists exactly when its change does. One delivery per (event,
 * publisher), so one failing target never blocks or duplicates the others. The MongoDB, PostgreSQL
 * and memory stores implement it.
 *
 * @experimental
 */
export interface OutboxStore extends TriageStore {
  /** Saves the report and its deliveries atomically; throws (storing neither) when it cannot. */
  saveWithEvents(report: FeedbackReport, entries: readonly OutboxEntry[]): Promise<void>;
  /**
   * Sets the status and writes the deliveries `entries` returns, atomically. `entries` is called
   * with the change as the store sees it (previous status, next sequence) and may return none.
   * False when there is no such report.
   */
  setStatusWithEvents(
    id: string,
    status: FeedbackStatus,
    resolution: string | null,
    entries: (change: StatusChange) => readonly OutboxEntry[],
  ): Promise<boolean>;
  /**
   * Leases up to `limit` pending deliveries for `publisher` that are due at `now`, until
   * `now + leaseMs`, and counts the attempt. A leased delivery is not handed out again until the
   * lease runs out, so several relays can share a store.
   */
  claimPending(publisher: string, limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]>;
  /*
   * The outcomes below apply only while the delivery is still pending under `lease`, the token its
   * claim returned, and say whether they did: false means another claim holds it now (the lease
   * ran out), or it was already recorded.
   */
  markDelivered(eventId: string, publisher: string, lease: string, at: Date): Promise<boolean>;
  /** Releases the lease and schedules the next attempt. */
  markFailed(eventId: string, publisher: string, lease: string, error: string, nextAttemptAt: Date): Promise<boolean>;
  /** Gives up: the delivery stays, dead, until it is re-driven. */
  markDead(eventId: string, publisher: string, lease: string, error: string, at: Date): Promise<boolean>;
  /**
   * Hands a leased delivery back unsent: due as before, the claim's attempt not counted, the last
   * error kept. For a relay that stops, or whose lease is too short for another publish.
   */
  release(eventId: string, publisher: string, lease: string): Promise<boolean>;
  /** Makes matching dead deliveries pending again, due at `now`, with their attempts reset. Returns how many. */
  redrive(filter: RedriveFilter, now: Date): Promise<number>;
  /**
   * Deletes deliveries delivered before `before` (strictly earlier) and returns how many. Pending
   * and dead deliveries, and reports, are never removed. For a host to run on a schedule: until it
   * does, delivered events keep their payloads (the message, the page, the reporter id).
   * Optional, so a store written before 0.3 still type-checks; every Earful store has it.
   */
  purgeDelivered?(before: Date): Promise<number>;
  outboxStats(publisher: string): Promise<OutboxStats>;
}
