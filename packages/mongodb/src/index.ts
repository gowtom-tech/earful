import {
  anonymizeEventJson,
  type ClaimedDelivery,
  FEEDBACK_STATUSES,
  type FeedbackReport,
  type FeedbackStatus,
  isOpenStatus,
  type ListOptions,
  type OutboxEntry,
  type OutboxStats,
  type OutboxStore,
  type RedriveFilter,
  type StatusChange,
  type StoredFile,
  toIdPrefix,
} from "@earful-dev/core";
import type { Collection, Db, Filter, UpdateFilter } from "mongodb";

/**
 * One delivery, embedded in its report's document so that the report (or status change) and its
 * events are one atomic write, with no multi-document transaction (Cosmos DB at wire version 8).
 * The .NET Earful.MongoDB store writes the same shape. @experimental
 */
export interface DeliveryDocument {
  eventId: string;
  publisher: string;
  type: string;
  payload: string;
  state: "pending" | "delivered" | "dead";
  attempts: number;
  /** Null once delivered or dead, so the claim index only holds pending deliveries. */
  nextAttemptAt: Date | null;
  lockedUntil: Date;
  /** Marks the deliveries one claim took. */
  lease: string | null;
  createdAt: Date;
  deliveredAt: Date | null;
  deadAt: Date | null;
  lastError: string | null;
}

/** A stored report. `_id` is the UUID as a string, the same as the .NET Earful.MongoDB store. */
export interface FeedbackDocument {
  _id: string;
  category: string;
  message: string;
  contactEmail: string | null;
  page: string | null;
  reporterId: string | null;
  userAgent: string | null;
  files: StoredFile[];
  status: FeedbackStatus;
  createdAt: Date;
  resolvedAt: Date | null;
  resolution: string | null;
  /** The event outbox. Absent until events are used. @experimental */
  outbox?: DeliveryDocument[];
  /** How many status changes have written events, to number the next. @experimental */
  statusChangeCount?: number;
}

export interface MongoFeedbackStoreOptions {
  /** Default "feedback_reports". */
  collection?: string;
}

const EPOCH = new Date(0);
const WITHOUT_OUTBOX = { projection: { outbox: 0, statusChangeCount: 0 } } as const;
const reportIdOf = (eventId: string) => eventId.slice(0, eventId.indexOf(":"));

/**
 * Reports in a MongoDB collection. Also works on Azure Cosmos DB's MongoDB API: no transactions,
 * simple indexes. Call `ensureIndexes()` at startup; without it everything still works, listing
 * and event claims just scan.
 *
 * It is also an event outbox (experimental): deliveries live in the report's own document, so
 * the report and its events are written together or not at all.
 */
export class MongoFeedbackStore implements OutboxStore {
  readonly collection: Collection<FeedbackDocument>;

  constructor(db: Db, options: MongoFeedbackStoreOptions = {}) {
    this.collection = db.collection<FeedbackDocument>(options.collection ?? "feedback_reports");
  }

  async ensureIndexes(): Promise<void> {
    await this.collection.createIndex({ status: 1, createdAt: -1 }, { name: "status_createdAt" });
    // Single-field indexes: Cosmos DB does not take compound indexes over array fields.
    await this.collection.createIndex({ "outbox.nextAttemptAt": 1 }, { name: "outbox_nextAttemptAt" });
    await this.collection.createIndex({ "outbox.state": 1 }, { name: "outbox_state" });
  }

  async save(r: FeedbackReport): Promise<void> {
    await this.collection.insertOne(toDocument(r));
  }

  /** @experimental */
  async saveWithEvents(r: FeedbackReport, entries: readonly OutboxEntry[]): Promise<void> {
    await this.collection.insertOne({ ...toDocument(r), outbox: entries.map(toDelivery) });
  }

  /**
   * Optimistic: reads the status and change count, then updates only if neither moved, so the
   * previous status and the sequence are exact. @experimental
   */
  async setStatusWithEvents(
    id: string,
    status: FeedbackStatus,
    resolution: string | null,
    entries: (change: StatusChange) => readonly OutboxEntry[],
  ): Promise<boolean> {
    requireString(id, "id");
    if (!FEEDBACK_STATUSES.includes(status)) throw new RangeError(`status must be one of ${FEEDBACK_STATUSES.join(", ")}`);
    for (let attempt = 0; attempt < 10; attempt++) {
      const doc = await this.collection.findOne({ _id: id }, { projection: { status: 1, statusChangeCount: 1 } });
      if (!doc) return false;
      const count = doc.statusChangeCount ?? 0;
      const changedAt = new Date();
      const written = entries({ reportId: id, previousStatus: doc.status, status, resolution, changedAt, sequence: count + 1 });
      const update: UpdateFilter<FeedbackDocument> = { $set: { status, resolution, resolvedAt: isOpenStatus(status) ? null : changedAt } };
      if (written.length > 0) {
        update.$set = { ...update.$set, statusChangeCount: count + 1 };
        update.$push = { outbox: { $each: written.map(toDelivery) } };
      }
      const filter: Filter<FeedbackDocument> = {
        _id: id,
        status: doc.status,
        statusChangeCount: count === 0 ? null : count,
      } as Filter<FeedbackDocument>;
      const result = await this.collection.updateOne(filter, update);
      if (result.matchedCount === 1) return true;
    }
    throw new Error(`The status of report ${id} kept changing underneath; try again.`);
  }

  /**
   * One conditional findOneAndUpdate per document, so two relays never lease the same delivery.
   * Every due delivery in a document is leased together, so a claim can return a little more than
   * `limit`. @experimental
   */
  async claimPending(publisher: string, limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]> {
    const due = { publisher, state: "pending" as const, nextAttemptAt: { $lte: now }, lockedUntil: { $lte: now } };
    const lockedUntil = new Date(now.getTime() + leaseMs);
    const claimed: ClaimedDelivery[] = [];
    while (claimed.length < limit) {
      const lease = crypto.randomUUID();
      const doc = await this.collection.findOneAndUpdate(
        { outbox: { $elemMatch: due } },
        { $set: { "outbox.$[d].lockedUntil": lockedUntil, "outbox.$[d].lease": lease }, $inc: { "outbox.$[d].attempts": 1 } },
        {
          arrayFilters: [
            { "d.publisher": publisher, "d.state": "pending", "d.nextAttemptAt": { $lte: now }, "d.lockedUntil": { $lte: now } },
          ],
          sort: { "outbox.nextAttemptAt": 1 },
          projection: { outbox: 1 },
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
      if (!doc) break;
      for (const d of doc.outbox ?? []) {
        if (d.lease !== lease) continue;
        claimed.push({
          eventId: d.eventId,
          publisher: d.publisher,
          type: d.type,
          reportId: doc._id,
          payload: d.payload,
          createdAt: new Date(d.createdAt),
          attempts: d.attempts,
          lease,
        });
      }
    }
    return claimed;
  }

  /** Updates the delivery only while it is pending under `lease`. */
  private async markDelivery(eventId: string, publisher: string, lease: string, update: UpdateFilter<FeedbackDocument>): Promise<boolean> {
    const result = await this.collection.updateOne(
      { _id: reportIdOf(eventId), outbox: { $elemMatch: { eventId, publisher, state: "pending", lease } } },
      update,
    );
    return result.matchedCount === 1;
  }

  private static set(fields: Record<string, unknown>): UpdateFilter<FeedbackDocument> {
    return {
      $set: Object.fromEntries(Object.entries({ ...fields, lockedUntil: EPOCH, lease: null }).map(([k, v]) => [`outbox.$.${k}`, v])),
    };
  }

  /** @experimental */
  async markDelivered(eventId: string, publisher: string, lease: string, at: Date): Promise<boolean> {
    return this.markDelivery(
      eventId,
      publisher,
      lease,
      MongoFeedbackStore.set({ state: "delivered", deliveredAt: at, nextAttemptAt: null, lastError: null }),
    );
  }

  /** @experimental */
  async markFailed(eventId: string, publisher: string, lease: string, error: string, nextAttemptAt: Date): Promise<boolean> {
    return this.markDelivery(eventId, publisher, lease, MongoFeedbackStore.set({ nextAttemptAt, lastError: error }));
  }

  /** @experimental */
  async markDead(eventId: string, publisher: string, lease: string, error: string, at: Date): Promise<boolean> {
    return this.markDelivery(
      eventId,
      publisher,
      lease,
      MongoFeedbackStore.set({ state: "dead", deadAt: at, nextAttemptAt: null, lastError: error }),
    );
  }

  /** @experimental */
  async release(eventId: string, publisher: string, lease: string): Promise<boolean> {
    return this.markDelivery(eventId, publisher, lease, { ...MongoFeedbackStore.set({}), $inc: { "outbox.$.attempts": -1 } });
  }

  /** @experimental */
  async redrive(filter: RedriveFilter, now: Date): Promise<number> {
    if (filter.publisher !== undefined) requireString(filter.publisher, "publisher");
    if (filter.eventId !== undefined) requireString(filter.eventId, "eventId");
    const match: Record<string, unknown> = { state: "dead" };
    if (filter.publisher !== undefined) match.publisher = filter.publisher;
    if (filter.eventId !== undefined) match.eventId = filter.eventId;
    const query: Filter<FeedbackDocument> = { outbox: { $elemMatch: match } } as Filter<FeedbackDocument>;
    if (filter.eventId !== undefined) query._id = reportIdOf(filter.eventId);
    const docs = await this.collection.find(query, { projection: { outbox: 1 } }).toArray();
    const matches = (d: DeliveryDocument) => Object.entries(match).every(([k, v]) => d[k as keyof DeliveryDocument] === v);
    const count = docs.reduce((n, doc) => n + (doc.outbox ?? []).filter(matches).length, 0);
    if (count === 0) return 0;
    await this.collection.updateMany(
      { _id: { $in: docs.map((d) => d._id) } },
      {
        $set: {
          "outbox.$[d].state": "pending",
          "outbox.$[d].attempts": 0,
          "outbox.$[d].nextAttemptAt": now,
          "outbox.$[d].lockedUntil": EPOCH,
          "outbox.$[d].deadAt": null,
        },
      },
      { arrayFilters: [Object.fromEntries(Object.entries(match).map(([k, v]) => [`d.${k}`, v]))] },
    );
    return count;
  }

  /** @experimental */
  async purgeDelivered(before: Date): Promise<number> {
    const delivered = { state: "delivered" as const, deliveredAt: { $lt: before } };
    const isPurged = (d: DeliveryDocument) => d.state === "delivered" && d.deliveredAt !== null && new Date(d.deliveredAt) < before;
    // One report at a time, reading each one as it was before the pull, so the count is exactly
    // what this call removed (Cosmos DB has no aggregation that would report it for an updateMany).
    let count = 0;
    for (;;) {
      const doc = await this.collection.findOneAndUpdate(
        { outbox: { $elemMatch: delivered } } as Filter<FeedbackDocument>,
        { $pull: { outbox: delivered } } as UpdateFilter<FeedbackDocument>,
        { projection: { outbox: 1 }, returnDocument: "before", includeResultMetadata: false },
      );
      if (!doc) return count;
      count += (doc.outbox ?? []).filter(isPurged).length;
    }
  }

  /** @experimental */
  async outboxStats(publisher: string): Promise<OutboxStats> {
    const groups = await this.collection
      .aggregate<{ _id: string; n: number; oldest: Date | null }>([
        { $match: { "outbox.state": { $in: ["pending", "dead"] } } },
        { $unwind: "$outbox" },
        { $match: { "outbox.publisher": publisher, "outbox.state": { $in: ["pending", "dead"] } } },
        { $group: { _id: "$outbox.state", n: { $sum: 1 }, oldest: { $min: "$outbox.createdAt" } } },
      ])
      .toArray();
    const pending = groups.find((g) => g._id === "pending");
    return {
      pending: pending?.n ?? 0,
      dead: groups.find((g) => g._id === "dead")?.n ?? 0,
      oldestPendingAt: pending?.oldest ? new Date(pending.oldest) : null,
    };
  }

  async list(options: ListOptions = {}): Promise<FeedbackReport[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const docs = await this.collection
      .find(options.status ? { status: options.status } : {}, WITHOUT_OUTBOX)
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
    return docs.map(toReport);
  }

  async find(idOrPrefix: string): Promise<FeedbackReport | null> {
    const prefix = toIdPrefix(idOrPrefix);
    if (!prefix) return null;
    // The prefix is only hex and dashes, so it is safe inside a regular expression.
    const docs = await this.collection
      .find({ _id: { $regex: `^${prefix}` } }, WITHOUT_OUTBOX)
      .limit(2)
      .toArray();
    return docs.length === 1 && docs[0] ? toReport(docs[0]) : null;
  }

  async setStatus(id: string, status: FeedbackStatus, resolution: string | null = null): Promise<boolean> {
    requireString(id, "id");
    if (!FEEDBACK_STATUSES.includes(status)) throw new RangeError(`status must be one of ${FEEDBACK_STATUSES.join(", ")}`);
    const result = await this.collection.updateOne(
      { _id: id },
      { $set: { status, resolution, resolvedAt: isOpenStatus(status) ? null : new Date() } },
    );
    return result.matchedCount === 1;
  }

  async anonymizeReporter(reporterId: string): Promise<{ reports: number; fileKeys: string[] }> {
    requireString(reporterId, "reporterId");
    const docs = await this.collection.find({ reporterId }, { projection: { _id: 1, files: 1, outbox: 1 } }).toArray();
    if (docs.length === 0) return { reports: 0, fileKeys: [] };
    const ids = docs.map((d) => d._id);
    // Events first: once the reports forget their reporter, nothing finds these events by reporter
    // again, so a failure here must leave the reports as they were for a retry to find.
    await this.#anonymizeEvents(docs);
    await this.collection.updateMany({ _id: { $in: ids } }, { $set: { reporterId: null, contactEmail: null, userAgent: null, files: [] } });
    // Again, for events added between the two writes.
    await this.#anonymizeEvents(await this.collection.find({ _id: { $in: ids } }, { projection: { _id: 1, outbox: 1 } }).toArray());
    return { reports: docs.length, fileKeys: docs.flatMap((d) => (d.files ?? []).map((f) => f.key)) };
  }

  /**
   * Events still in the outbox lose the same fields. Each payload is set by position, so a relay
   * marking a delivery at the same moment is not overwritten. Running it again is harmless.
   */
  async #anonymizeEvents(docs: readonly Pick<FeedbackDocument, "_id" | "outbox">[]): Promise<void> {
    for (const doc of docs) {
      if (!doc.outbox?.length) continue;
      const set = Object.fromEntries(doc.outbox.map((d, i) => [`outbox.${i}.payload`, anonymizeEventJson(d.payload)]));
      await this.collection.updateOne({ _id: doc._id }, { $set: set });
    }
  }
}

function toDocument(r: FeedbackReport): FeedbackDocument {
  return {
    _id: r.id,
    category: r.category,
    message: r.message,
    contactEmail: r.contactEmail,
    page: r.page,
    reporterId: r.reporterId,
    userAgent: r.userAgent,
    files: r.files.map((f) => ({ key: f.key, contentType: f.contentType, size: f.size })),
    status: r.status,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt,
    resolution: r.resolution,
  };
}

function toDelivery(e: OutboxEntry): DeliveryDocument {
  return {
    eventId: e.eventId,
    publisher: e.publisher,
    type: e.type,
    payload: e.payload,
    state: "pending",
    attempts: 0,
    nextAttemptAt: e.createdAt,
    lockedUntil: EPOCH,
    lease: null,
    createdAt: e.createdAt,
    deliveredAt: null,
    deadAt: null,
    lastError: null,
  };
}

function toReport(d: FeedbackDocument): FeedbackReport {
  return {
    id: d._id,
    category: d.category,
    message: d.message,
    contactEmail: d.contactEmail ?? null,
    page: d.page ?? null,
    reporterId: d.reporterId ?? null,
    userAgent: d.userAgent ?? null,
    files: (d.files ?? []).map((f) => ({ key: f.key, contentType: f.contentType, size: Number(f.size) })),
    status: d.status,
    createdAt: new Date(d.createdAt),
    resolvedAt: d.resolvedAt ? new Date(d.resolvedAt) : null,
    resolution: d.resolution ?? null,
  };
}

/**
 * MongoDB reads an object in a filter as operators: `{ $ne: null }` passed as a reporter id would
 * match every report. Ids reach the store from host code that may pass request JSON straight through,
 * so anything but a string is refused before it becomes part of a query.
 */
function requireString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`);
}
