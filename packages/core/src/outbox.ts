/**
 * Writing events: a store wrapper whose `save` and `setStatus` write the report's events into the
 * outbox in the same write.
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import {
  eventId,
  REPORT_CREATED,
  REPORT_STATUS_CHANGED,
  reportCreatedEvent,
  reportStatusChangedEvent,
  type StatusChangeDetails,
  serializeEvent,
} from "./events.js";
import { currentTraceContext } from "./telemetry.js";
import type {
  ClaimedDelivery,
  EventPublisher,
  FeedbackReport,
  FeedbackStatus,
  FeedbackStore,
  ListOptions,
  OutboxEntry,
  OutboxStats,
  OutboxStore,
  RedriveFilter,
} from "./types.js";

const OUTBOX_METHODS = [
  "saveWithEvents",
  "setStatusWithEvents",
  "claimPending",
  "markDelivered",
  "markFailed",
  "markDead",
  "release",
  "redrive",
  "outboxStats",
] as const;

/** Whether `store` can keep events (implements `OutboxStore`). @experimental */
export function isOutboxStore(store: unknown): store is OutboxStore {
  if (typeof store !== "object" || store === null) return false;
  const s = store as Record<string, unknown>;
  return OUTBOX_METHODS.every((m) => typeof s[m] === "function");
}

/** Fails loudly: tasks must never fall back to best effort. */
export function requireOutboxStore(store: unknown, publishers: readonly EventPublisher[]): OutboxStore {
  if (!isOutboxStore(store)) {
    const name = (store as object | null)?.constructor?.name ?? String(store);
    throw new Error(
      `earful: event publishers (${publishers.map((p) => p.name).join(", ")}) are configured, but the store ${name} has no outbox. ` +
        "Use a store that implements OutboxStore (MongoDB, PostgreSQL or the memory store), or remove the publishers.",
    );
  }
  const names = new Set<string>();
  for (const p of publishers) {
    if (!p.name) throw new Error("earful: every event publisher needs a name.");
    if (names.has(p.name)) throw new Error(`earful: two event publishers are both named "${p.name}".`);
    names.add(p.name);
  }
  return store;
}

/** Settings of `withEvents`. @experimental */
export interface EventsOptions {
  /** The CloudEvents `source`: who emits the events, e.g. "https://shop.example". */
  source: string;
  /** Who gets them. Pass the same list to `startEventRelay` / `relayOnce`. */
  publishers: readonly EventPublisher[];
  /** For tests. */
  now?: () => Date;
}

/**
 * Returns a store that writes events: `save` writes `report.created` and `setStatus` writes
 * `report.status_changed` (when the status changes) for every publisher, in the same write as the
 * change. Use the returned store everywhere (the feedback handler and your triage tools), or status
 * changes made through the raw store send no event.
 *
 * Throws at once when there are publishers and the store has no outbox. With no publishers it
 * returns `store` unchanged.
 *
 * @experimental
 */
export function withEvents<S extends FeedbackStore>(store: S, options: EventsOptions): S | OutboxStore {
  if (options.publishers.length === 0) return store;
  if (!options.source) throw new Error("earful: events need a source, e.g. the site's https URL.");
  return new EventingStore(requireOutboxStore(store, options.publishers), options);
}

class EventingStore implements OutboxStore {
  private readonly now: () => Date;

  constructor(
    private readonly inner: OutboxStore,
    private readonly options: EventsOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  save(report: FeedbackReport): Promise<void> {
    const traceContext = currentTraceContext();
    const createdAt = this.now();
    const entries = this.options.publishers.map(
      (p): OutboxEntry => ({
        eventId: eventId(report.id, REPORT_CREATED, 1),
        publisher: p.name,
        type: REPORT_CREATED,
        reportId: report.id,
        payload: serializeEvent(
          reportCreatedEvent(report, { source: this.options.source, includeContactEmail: p.includeContactEmail === true, traceContext }),
        ),
        createdAt,
      }),
    );
    return this.inner.saveWithEvents(report, entries);
  }

  setStatus(id: string, status: FeedbackStatus, resolution: string | null = null, details: StatusChangeDetails = {}): Promise<boolean> {
    // Read now, in the caller's context: the store may run the callback somewhere else.
    const traceContext = currentTraceContext();
    return this.inner.setStatusWithEvents(id, status, resolution, (change) => {
      if (change.previousStatus === change.status) return [];
      const event = reportStatusChangedEvent(
        { ...change, actor: details.actor, reason: details.reason, links: details.links },
        { source: this.options.source, traceContext },
      );
      const payload = serializeEvent(event);
      const createdAt = this.now();
      return this.options.publishers.map((p) => ({
        eventId: eventId(id, REPORT_STATUS_CHANGED, change.sequence),
        publisher: p.name,
        type: REPORT_STATUS_CHANGED,
        reportId: id,
        payload,
        createdAt,
      }));
    });
  }

  list(options?: ListOptions) {
    return this.inner.list(options);
  }
  find(idOrPrefix: string) {
    return this.inner.find(idOrPrefix);
  }
  anonymizeReporter(reporterId: string) {
    return this.inner.anonymizeReporter(reporterId);
  }
  saveWithEvents(report: FeedbackReport, entries: readonly OutboxEntry[]) {
    return this.inner.saveWithEvents(report, entries);
  }
  setStatusWithEvents(...args: Parameters<OutboxStore["setStatusWithEvents"]>) {
    return this.inner.setStatusWithEvents(...args);
  }
  claimPending(publisher: string, limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]> {
    return this.inner.claimPending(publisher, limit, now, leaseMs);
  }
  markDelivered(eventId: string, publisher: string, lease: string, at: Date) {
    return this.inner.markDelivered(eventId, publisher, lease, at);
  }
  markFailed(eventId: string, publisher: string, lease: string, error: string, nextAttemptAt: Date) {
    return this.inner.markFailed(eventId, publisher, lease, error, nextAttemptAt);
  }
  markDead(eventId: string, publisher: string, lease: string, error: string, at: Date) {
    return this.inner.markDead(eventId, publisher, lease, error, at);
  }
  release(eventId: string, publisher: string, lease: string) {
    return this.inner.release(eventId, publisher, lease);
  }
  redrive(filter: RedriveFilter, now: Date) {
    return this.inner.redrive(filter, now);
  }

  purgeDelivered(before: Date) {
    if (!this.inner.purgeDelivered) return Promise.reject(new Error("This store cannot purge delivered events."));
    return this.inner.purgeDelivered(before);
  }
  outboxStats(publisher: string): Promise<OutboxStats> {
    return this.inner.outboxStats(publisher);
  }
}
