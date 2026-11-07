import {
  type FeedbackReport,
  type FeedbackStatus,
  type ListOptions,
  type StoredFile,
  type TriageStore,
  toIdPrefix,
} from "@feedback-relay/core";
import type { Collection, Db } from "mongodb";

/** A stored report. `_id` is the UUID as a string, the same as the .NET FeedbackRelay.MongoDB store. */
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
}

export interface MongoFeedbackStoreOptions {
  /** Default "feedback_reports". */
  collection?: string;
}

const STATUSES: readonly FeedbackStatus[] = ["new", "addressed", "dismissed"];

/**
 * Reports in a MongoDB collection. Also works on Azure Cosmos DB's MongoDB API: no transactions,
 * one simple compound index. Call `ensureIndexes()` at startup; without it everything still works,
 * listing just scans.
 */
export class MongoFeedbackStore implements TriageStore {
  readonly collection: Collection<FeedbackDocument>;

  constructor(db: Db, options: MongoFeedbackStoreOptions = {}) {
    this.collection = db.collection<FeedbackDocument>(options.collection ?? "feedback_reports");
  }

  async ensureIndexes(): Promise<void> {
    await this.collection.createIndex({ status: 1, createdAt: -1 }, { name: "status_createdAt" });
  }

  async save(r: FeedbackReport): Promise<void> {
    await this.collection.insertOne(toDocument(r));
  }

  async list(options: ListOptions = {}): Promise<FeedbackReport[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const docs = await this.collection
      .find(options.status ? { status: options.status } : {})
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
      .find({ _id: { $regex: `^${prefix}` } })
      .limit(2)
      .toArray();
    return docs.length === 1 && docs[0] ? toReport(docs[0]) : null;
  }

  async setStatus(id: string, status: FeedbackStatus, resolution: string | null = null): Promise<boolean> {
    if (!STATUSES.includes(status)) throw new RangeError(`status must be one of ${STATUSES.join(", ")}`);
    const result = await this.collection.updateOne(
      { _id: id },
      { $set: { status, resolution, resolvedAt: status === "new" ? null : new Date() } },
    );
    return result.matchedCount === 1;
  }

  async anonymizeReporter(reporterId: string): Promise<{ reports: number; fileKeys: string[] }> {
    const docs = await this.collection.find({ reporterId }, { projection: { _id: 1, files: 1 } }).toArray();
    if (docs.length === 0) return { reports: 0, fileKeys: [] };
    await this.collection.updateMany(
      { _id: { $in: docs.map((d) => d._id) } },
      { $set: { reporterId: null, contactEmail: null, userAgent: null, files: [] } },
    );
    return { reports: docs.length, fileKeys: docs.flatMap((d) => (d.files ?? []).map((f) => f.key)) };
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
