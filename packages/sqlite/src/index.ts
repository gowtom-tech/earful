import {
  type AcceptedFile,
  anonymizeEventJson,
  type ClaimedDelivery,
  FEEDBACK_STATUSES,
  type FeedbackReport,
  type FeedbackStatus,
  type FileStore,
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

/** Parameter value accepted by SQLite prepared statements (`node:sqlite` and `better-sqlite3`). */
export type SqliteValue = string | number | bigint | Uint8Array | null;

/** Result returned by `SqliteStatement.run()`. */
export interface SqliteRunResult {
  changes: number | bigint;
}

/** Prepared statement shape shared by Node's `node:sqlite` (`StatementSync`) and `better-sqlite3`. */
export interface SqliteStatement {
  run(...params: SqliteValue[]): SqliteRunResult;
  get(...params: SqliteValue[]): Record<string, unknown> | undefined;
  all(...params: SqliteValue[]): Record<string, unknown>[];
}

/**
 * Synchronous SQLite database handle: both Node's built-in `DatabaseSync` (`node:sqlite`) and
 * `better-sqlite3`'s `Database` satisfy this interface without a wrapper or native dependency.
 */
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

const EPOCH = "1970-01-01T00:00:00.000Z";
const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DELETE_BATCH_SIZE = 500;
const iso = (d: Date) => d.toISOString();

/** A safe unquoted SQLite table identifier (e.g. "feedback_reports"). */
function identifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Not a safe table name: ${name}`);
  return name;
}

function busyTimeout(ms: number | undefined): number {
  const value = ms ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`busyTimeoutMs must be a non-negative integer, got ${value}`);
  return value;
}

function applyPragmas(db: SqliteDatabase, busyTimeoutMs: number): void {
  db.exec(`PRAGMA foreign_keys = ON;\nPRAGMA busy_timeout = ${busyTimeoutMs};\nPRAGMA journal_mode = WAL;`);
}

function inTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite may have already rolled back on a fatal error.
    }
    throw error;
  }
}

export interface SqliteFeedbackStoreOptions {
  /** Default "feedback_reports". Matches the shared cross-language SQLite schema. */
  table?: string;
  /**
   * The `SqliteFileStore` table in the same database, if files live there. `anonymizeReporter`
   * then deletes the reporter's files inside the same transaction that anonymises the reports, so
   * a failure changes nothing and a retry starts clean.
   */
  filesTable?: string;
  /**
   * The event outbox table (experimental). Default "feedback_outbox" next to the default report
   * table, otherwise "<table>_outbox".
   */
  outboxTable?: string;
  /** SQLite `PRAGMA busy_timeout` in milliseconds set by `ensureSchema()`. Default 5000. */
  busyTimeoutMs?: number;
}

/**
 * Reports in a SQLite database. Run `ensureSchema()` once (or put `schemaSql()` in your migrations).
 * Implements the triage extras: list, find by short ref, set status, anonymise on account deletion.
 *
 * It is also an event outbox (experimental): each delivery is a row in the outbox table, written
 * inside the same `BEGIN IMMEDIATE` transaction as the report or status change it describes.
 */
export class SqliteFeedbackStore implements OutboxStore {
  readonly #db: SqliteDatabase;
  readonly #table: string;
  readonly #filesTable: string | null;
  readonly #outbox: string;
  readonly #busyTimeoutMs: number;

  constructor(db: SqliteDatabase, options: SqliteFeedbackStoreOptions = {}) {
    this.#db = db;
    this.#table = identifier(options.table ?? "feedback_reports");
    this.#filesTable = options.filesTable ? identifier(options.filesTable) : null;
    this.#outbox = identifier(options.outboxTable ?? (this.#table === "feedback_reports" ? "feedback_outbox" : `${this.#table}_outbox`));
    this.#busyTimeoutMs = busyTimeout(options.busyTimeoutMs);
  }

  /** The idempotent DDL for migration tools. */
  schemaSql(): string {
    const index = `${this.#table}_status_created_idx`;
    const due = `${this.#outbox}_due_idx`;
    return `CREATE TABLE IF NOT EXISTS ${this.#table} (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  contact_email TEXT,
  page TEXT,
  reporter_id TEXT,
  user_agent TEXT,
  files TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'new',
  status_change_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS ${index} ON ${this.#table} (status, created_at DESC);
CREATE TABLE IF NOT EXISTS ${this.#outbox} (
  event_id TEXT NOT NULL,
  publisher TEXT NOT NULL,
  report_id TEXT NOT NULL REFERENCES ${this.#table} (id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  locked_until TEXT NOT NULL DEFAULT '${EPOCH}',
  lease TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  dead_at TEXT,
  last_error TEXT,
  PRIMARY KEY (event_id, publisher)
);
CREATE INDEX IF NOT EXISTS ${due} ON ${this.#outbox} (publisher, next_attempt_at) WHERE state = 'pending';`;
  }

  async ensureSchema(): Promise<void> {
    applyPragmas(this.#db, this.#busyTimeoutMs);
    this.#db.exec(this.schemaSql());
    this.#ensureStatusChangeCount();
  }

  #ensureStatusChangeCount(): void {
    const columns = this.#db.prepare(`PRAGMA table_info(${this.#table})`).all();
    if (!columns.some((col) => col.name === "status_change_count")) {
      this.#db.exec(`ALTER TABLE ${this.#table} ADD COLUMN status_change_count INTEGER NOT NULL DEFAULT 0;`);
    }
  }

  #insertReport(r: FeedbackReport): void {
    this.#db
      .prepare(
        `INSERT INTO ${this.#table} (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.category,
        r.message,
        r.contactEmail,
        r.page,
        r.reporterId,
        r.userAgent,
        JSON.stringify(r.files),
        r.status,
        iso(r.createdAt),
        r.resolvedAt ? iso(r.resolvedAt) : null,
        r.resolution,
      );
  }

  #insertOutboxEntries(reportId: string, entries: readonly OutboxEntry[]): void {
    const stmt = this.#db.prepare(
      `INSERT INTO ${this.#outbox} (event_id, publisher, report_id, type, payload, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of entries) {
      const createdAt = iso(e.createdAt);
      stmt.run(e.eventId, e.publisher, reportId, e.type, e.payload, createdAt, createdAt);
    }
  }

  async save(r: FeedbackReport): Promise<void> {
    this.#insertReport(r);
  }

  /** @experimental */
  async saveWithEvents(r: FeedbackReport, entries: readonly OutboxEntry[]): Promise<void> {
    if (entries.length === 0) return this.save(r);
    inTransaction(this.#db, () => {
      this.#insertReport(r);
      this.#insertOutboxEntries(r.id, entries);
    });
  }

  /**
   * Updates status and writes outbox entries inside one `BEGIN IMMEDIATE` transaction so the
   * previous status and change sequence are exact. @experimental
   */
  async setStatusWithEvents(
    id: string,
    status: FeedbackStatus,
    resolution: string | null,
    entries: (change: StatusChange) => readonly OutboxEntry[],
  ): Promise<boolean> {
    if (!FEEDBACK_STATUSES.includes(status)) throw new RangeError(`status must be one of ${FEEDBACK_STATUSES.join(", ")}`);
    return inTransaction(this.#db, () => {
      const current = this.#db.prepare(`SELECT status, status_change_count FROM ${this.#table} WHERE id = ?`).get(id);
      if (!current) return false;
      const previousStatus = current.status as FeedbackStatus;
      const count = Number(current.status_change_count ?? 0);
      const changedAt = new Date();
      const written = entries({ reportId: id, previousStatus, status, resolution, changedAt, sequence: count + 1 });
      this.#db
        .prepare(`UPDATE ${this.#table} SET status = ?, resolution = ?, resolved_at = ?, status_change_count = ? WHERE id = ?`)
        .run(status, resolution, isOpenStatus(status) ? null : iso(changedAt), written.length > 0 ? count + 1 : count, id);
      if (written.length > 0) this.#insertOutboxEntries(id, written);
      return true;
    });
  }

  /**
   * Leases due deliveries inside a `BEGIN IMMEDIATE` transaction so concurrent relays never claim
   * the same row within its lease. @experimental
   */
  async claimPending(publisher: string, limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]> {
    const nowIso = iso(now);
    const lockedUntil = iso(new Date(now.getTime() + leaseMs));
    const lease = crypto.randomUUID();
    return inTransaction(this.#db, () => {
      const rows = this.#db
        .prepare(
          `SELECT event_id, publisher, type, report_id, payload, created_at, attempts
           FROM ${this.#outbox}
           WHERE publisher = ? AND state = 'pending' AND next_attempt_at <= ? AND locked_until <= ?
           ORDER BY created_at, event_id
           LIMIT ?`,
        )
        .all(publisher, nowIso, nowIso, limit);
      if (rows.length === 0) return [];
      const mark = this.#db.prepare(
        `UPDATE ${this.#outbox} SET attempts = attempts + 1, locked_until = ?, lease = ? WHERE event_id = ? AND publisher = ?`,
      );
      return rows.map((row) => {
        const eventId = String(row.event_id);
        const pub = String(row.publisher);
        mark.run(lockedUntil, lease, eventId, pub);
        return {
          eventId,
          publisher: pub,
          type: String(row.type),
          reportId: String(row.report_id),
          payload: String(row.payload),
          createdAt: date(row.created_at) as Date,
          attempts: Number(row.attempts) + 1,
          lease,
        };
      });
    });
  }

  /** Updates the delivery only while it is pending under `lease`. */
  #markLeased(eventId: string, publisher: string, lease: string, set: string, values: SqliteValue[]): boolean {
    const res = this.#db
      .prepare(
        `UPDATE ${this.#outbox} SET ${set}, locked_until = '${EPOCH}', lease = NULL
         WHERE event_id = ? AND publisher = ? AND state = 'pending' AND lease = ?`,
      )
      .run(...values, eventId, publisher, lease);
    return Number(res.changes) > 0;
  }

  /** @experimental */
  async markDelivered(eventId: string, publisher: string, lease: string, at: Date): Promise<boolean> {
    return this.#markLeased(eventId, publisher, lease, "state = 'delivered', delivered_at = ?, next_attempt_at = NULL, last_error = NULL", [
      iso(at),
    ]);
  }

  /** @experimental */
  async markFailed(eventId: string, publisher: string, lease: string, error: string, nextAttemptAt: Date): Promise<boolean> {
    return this.#markLeased(eventId, publisher, lease, "next_attempt_at = ?, last_error = ?", [iso(nextAttemptAt), error]);
  }

  /** @experimental */
  async markDead(eventId: string, publisher: string, lease: string, error: string, at: Date): Promise<boolean> {
    return this.#markLeased(eventId, publisher, lease, "state = 'dead', dead_at = ?, next_attempt_at = NULL, last_error = ?", [
      iso(at),
      error,
    ]);
  }

  /** @experimental */
  async release(eventId: string, publisher: string, lease: string): Promise<boolean> {
    return this.#markLeased(eventId, publisher, lease, "attempts = attempts - 1", []);
  }

  /** @experimental */
  async redrive(filter: RedriveFilter, now: Date): Promise<number> {
    const publisher = filter.publisher ?? null;
    const eventId = filter.eventId ?? null;
    const res = this.#db
      .prepare(
        `UPDATE ${this.#outbox} SET state = 'pending', attempts = 0, next_attempt_at = ?, locked_until = '${EPOCH}', dead_at = NULL
         WHERE state = 'dead' AND (? IS NULL OR publisher = ?) AND (? IS NULL OR event_id = ?)`,
      )
      .run(iso(now), publisher, publisher, eventId, eventId);
    return Number(res.changes);
  }

  /** @experimental */
  async purgeDelivered(before: Date): Promise<number> {
    const res = this.#db.prepare(`DELETE FROM ${this.#outbox} WHERE state = 'delivered' AND delivered_at < ?`).run(iso(before));
    return Number(res.changes);
  }

  /** @experimental */
  async outboxStats(publisher: string): Promise<OutboxStats> {
    const rows = this.#db
      .prepare(
        `SELECT state, COUNT(*) AS n, MIN(created_at) AS oldest FROM ${this.#outbox}
         WHERE publisher = ? AND state IN ('pending', 'dead') GROUP BY state`,
      )
      .all(publisher);
    const pending = rows.find((r) => r.state === "pending");
    const dead = rows.find((r) => r.state === "dead");
    return { pending: Number(pending?.n ?? 0), dead: Number(dead?.n ?? 0), oldestPendingAt: pending ? date(pending.oldest) : null };
  }

  async list(options: ListOptions = {}): Promise<FeedbackReport[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const rows = options.status
      ? this.#db.prepare(`SELECT * FROM ${this.#table} WHERE status = ? ORDER BY created_at DESC LIMIT ?`).all(options.status, limit)
      : this.#db.prepare(`SELECT * FROM ${this.#table} ORDER BY created_at DESC LIMIT ?`).all(limit);
    return rows.map(toReport);
  }

  async find(idOrPrefix: string): Promise<FeedbackReport | null> {
    const prefix = toIdPrefix(idOrPrefix);
    if (!prefix) return null;
    const rows = this.#db.prepare(`SELECT * FROM ${this.#table} WHERE id LIKE ? LIMIT 2`).all(`${prefix}%`);
    return rows.length === 1 && rows[0] ? toReport(rows[0]) : null;
  }

  async setStatus(id: string, status: FeedbackStatus, resolution: string | null = null): Promise<boolean> {
    if (!FEEDBACK_STATUSES.includes(status)) throw new RangeError(`status must be one of ${FEEDBACK_STATUSES.join(", ")}`);
    const resolvedAt = isOpenStatus(status) ? null : iso(new Date());
    const res = this.#db
      .prepare(`UPDATE ${this.#table} SET status = ?, resolution = ?, resolved_at = ? WHERE id = ?`)
      .run(status, resolution, resolvedAt, id);
    return Number(res.changes) === 1;
  }

  async anonymizeReporter(reporterId: string): Promise<{ reports: number; fileKeys: string[] }> {
    return inTransaction(this.#db, () => {
      const hasOutbox = Boolean(this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(this.#outbox));
      const rows = this.#db.prepare(`SELECT id, files FROM ${this.#table} WHERE reporter_id = ?`).all(reporterId);
      if (rows.length === 0) return { reports: 0, fileKeys: [] };
      if (hasOutbox) this.#anonymizeEvents(reporterId);
      if (this.#filesTable) {
        this.#db
          .prepare(`DELETE FROM ${this.#filesTable} WHERE report_id IN (SELECT id FROM ${this.#table} WHERE reporter_id = ?)`)
          .run(reporterId);
      }
      this.#db
        .prepare(
          `UPDATE ${this.#table} SET reporter_id = NULL, contact_email = NULL, user_agent = NULL, files = '[]' WHERE reporter_id = ?`,
        )
        .run(reporterId);
      return {
        reports: rows.length,
        fileKeys: rows.flatMap((row) => parseFiles(row.files).map((f) => f.key)),
      };
    });
  }

  #anonymizeEvents(reporterId: string): void {
    const eventRows = this.#db
      .prepare(
        `SELECT event_id, publisher, payload FROM ${this.#outbox}
         WHERE report_id IN (SELECT id FROM ${this.#table} WHERE reporter_id = ?)`,
      )
      .all(reporterId);
    if (eventRows.length === 0) return;
    const update = this.#db.prepare(`UPDATE ${this.#outbox} SET payload = ? WHERE event_id = ? AND publisher = ?`);
    for (const row of eventRows) {
      update.run(anonymizeEventJson(String(row.payload)), String(row.event_id), String(row.publisher));
    }
  }
}

function parseFiles(value: unknown): StoredFile[] {
  const files = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(files) ? (files as StoredFile[]) : [];
}

const date = (value: unknown) => (value === null || value === undefined ? null : new Date(value as string | Date));

function toReport(row: Record<string, unknown>): FeedbackReport {
  return {
    id: String(row.id),
    category: String(row.category),
    message: String(row.message),
    contactEmail: (row.contact_email as string | null) ?? null,
    page: (row.page as string | null) ?? null,
    reporterId: (row.reporter_id as string | null) ?? null,
    userAgent: (row.user_agent as string | null) ?? null,
    files: parseFiles(row.files),
    status: row.status as FeedbackStatus,
    createdAt: date(row.created_at) as Date,
    resolvedAt: date(row.resolved_at),
    resolution: (row.resolution as string | null) ?? null,
  };
}

export interface SqliteFileStoreOptions {
  /** Default "feedback_files". */
  table?: string;
  /** SQLite `PRAGMA busy_timeout` in milliseconds set by `ensureSchema()`. Default 5000. */
  busyTimeoutMs?: number;
}

/**
 * Files as `BLOB` rows, for apps with no object storage. Fine for the contract's limits (under
 * 10 MiB a report); for heavy use prefer S3 or Azure Blob.
 */
export class SqliteFileStore implements FileStore {
  readonly #db: SqliteDatabase;
  readonly #table: string;
  readonly #busyTimeoutMs: number;

  constructor(db: SqliteDatabase, options: SqliteFileStoreOptions = {}) {
    this.#db = db;
    this.#table = identifier(options.table ?? "feedback_files");
    this.#busyTimeoutMs = busyTimeout(options.busyTimeoutMs);
  }

  schemaSql(): string {
    return `CREATE TABLE IF NOT EXISTS ${this.#table} (
  key TEXT PRIMARY KEY,
  report_id TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS ${this.#table}_report_id_idx ON ${this.#table} (report_id);`;
  }

  async ensureSchema(): Promise<void> {
    applyPragmas(this.#db, this.#busyTimeoutMs);
    this.#db.exec(this.schemaSql());
  }

  async save(reportId: string, files: readonly AcceptedFile[]): Promise<StoredFile[]> {
    if (files.length === 0) return [];
    return inTransaction(this.#db, () => {
      const insert = this.#db.prepare(
        `INSERT INTO ${this.#table} (key, report_id, content_type, size, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const now = iso(new Date());
      const stored: StoredFile[] = [];
      for (const [i, file] of files.entries()) {
        const key = `${reportId}/${i + 1}.${file.extension}`;
        insert.run(key, reportId, file.contentType, file.bytes.length, file.bytes, now);
        stored.push({ key, contentType: file.contentType, size: file.bytes.length });
      }
      return stored;
    });
  }

  async read(key: string): Promise<Uint8Array | null> {
    const row = this.#db.prepare(`SELECT bytes FROM ${this.#table} WHERE key = ?`).get(key);
    const bytes = row?.bytes;
    return bytes instanceof Uint8Array ? new Uint8Array(bytes) : null;
  }

  async delete(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    inTransaction(this.#db, () => {
      for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
        const batch = keys.slice(i, i + DELETE_BATCH_SIZE);
        const placeholders = batch.map(() => "?").join(", ");
        this.#db.prepare(`DELETE FROM ${this.#table} WHERE key IN (${placeholders})`).run(...batch);
      }
    });
  }
}
