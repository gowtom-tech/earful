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

/**
 * The one thing these stores need from a database client: `pg`'s `Pool`, `Client` and
 * `@neondatabase/serverless` all have it. For postgres.js, wrap the client with `fromPostgresJs`.
 */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

/**
 * The part of a postgres.js `sql` instance (`import postgres from "postgres"`) these stores use.
 * Declared here so this package needs no dependency on postgres.js.
 */
export interface PostgresJsSql {
  unsafe(query: string, parameters?: unknown[]): PromiseLike<ArrayLike<Record<string, unknown>> & { count: number }>;
}

/**
 * Wraps a postgres.js client (the one Drizzle's `postgres-js` driver holds, for example) as a
 * `Queryable`, so the stores share an app's existing pool instead of opening a second one with pg.
 *
 * ```ts
 * const store = new PostgresFeedbackStore(fromPostgresJs(sql));
 * ```
 */
export function fromPostgresJs(sql: PostgresJsSql): Queryable {
  return {
    async query(text, values) {
      // Dates go as ISO text: a client that passes timestamps through unconverted (Drizzle sets its
      // client up that way) cannot send a Date object. Reads cope with either, see toReport.
      const params = values?.map((value) => (value instanceof Date ? value.toISOString() : value));
      // Without parameters postgres.js uses the simple protocol, which also runs the multi-statement schema.
      const result = await (params?.length ? sql.unsafe(text, params) : sql.unsafe(text));
      return { rows: Array.from(result), rowCount: result.count };
    },
  };
}

/** A SQL identifier, optionally schema-qualified ("feedback_reports", "app.feedback_reports"). */
function identifier(name: string): string {
  if (!/^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/.test(name)) throw new Error(`Not a safe table name: ${name}`);
  return name;
}

export interface PostgresFeedbackStoreOptions {
  /** Default "feedback_reports". Same schema as the .NET Earful.PostgreSql store. */
  table?: string;
  /**
   * The `PostgresFileStore` table in the same database, if files live there. `anonymizeReporter`
   * then deletes the reporter's files in the same statement that anonymises the reports, so a
   * failure changes nothing and a retry starts clean. Without it, the caller deletes the returned
   * keys itself (other file stores).
   */
  filesTable?: string;
  /**
   * The event outbox table (experimental). Default "feedback_outbox" next to the default report
   * table, otherwise "<table>_outbox".
   */
  outboxTable?: string;
}

const EPOCH = "1970-01-01T00:00:00.000Z";
const iso = (d: Date) => d.toISOString();

/**
 * Reports in a PostgreSQL table. Run `ensureSchema()` once (or put `schemaSql()` in your migrations).
 * Implements the triage extras: list, find by short ref, set status, anonymise on account deletion.
 *
 * It is also an event outbox (experimental): each delivery is a row in the outbox table, written
 * by the same SQL statement as the report or status change it describes. One statement is one
 * transaction, so this holds through any client (a pg pool, a shared postgres.js pool, Drizzle's
 * client) without pinning a connection for a BEGIN ... COMMIT.
 */
export class PostgresFeedbackStore implements OutboxStore {
  readonly #db: Queryable;
  readonly #table: string;
  readonly #filesTable: string | null;
  readonly #outbox: string;

  constructor(db: Queryable, options: PostgresFeedbackStoreOptions = {}) {
    this.#db = db;
    this.#table = identifier(options.table ?? "feedback_reports");
    this.#filesTable = options.filesTable ? identifier(options.filesTable) : null;
    this.#outbox = identifier(options.outboxTable ?? (this.#table === "feedback_reports" ? "feedback_outbox" : `${this.#table}_outbox`));
  }

  /**
   * The DDL, for migration tools. Idempotent, and it upgrades a table made by an earlier version:
   * it adds the `status_change_count` column and creates the outbox table.
   */
  schemaSql(): string {
    const index = `${this.#table.replace(".", "_")}_status_created_idx`;
    const due = `${this.#outbox.replace(".", "_")}_due_idx`;
    return `CREATE TABLE IF NOT EXISTS ${this.#table} (
  id uuid PRIMARY KEY,
  category text NOT NULL,
  message text NOT NULL,
  contact_email text,
  page text,
  reporter_id text,
  user_agent text,
  files jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'new',
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolution text
);
CREATE INDEX IF NOT EXISTS ${index} ON ${this.#table} (status, created_at DESC);
ALTER TABLE ${this.#table} ADD COLUMN IF NOT EXISTS status_change_count integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS ${this.#outbox} (
  event_id text NOT NULL,
  publisher text NOT NULL,
  report_id uuid NOT NULL REFERENCES ${this.#table} (id) ON DELETE CASCADE,
  type text NOT NULL,
  payload text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  locked_until timestamptz NOT NULL DEFAULT '${EPOCH}',
  lease text,
  created_at timestamptz NOT NULL,
  delivered_at timestamptz,
  dead_at timestamptz,
  last_error text,
  PRIMARY KEY (event_id, publisher)
);
CREATE INDEX IF NOT EXISTS ${due} ON ${this.#outbox} (publisher, next_attempt_at) WHERE state = 'pending';`;
  }

  async ensureSchema(): Promise<void> {
    await this.#db.query(this.schemaSql());
  }

  async save(r: FeedbackReport): Promise<void> {
    // The file list goes in as text, cast by the server: a client that types the parameter as jsonb
    // itself (postgres.js does) would otherwise encode the JSON string a second time.
    await this.#db.query(
      `INSERT INTO ${this.#table} (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9, $10, $11, $12)`,
      [
        r.id,
        r.category,
        r.message,
        r.contactEmail,
        r.page,
        r.reporterId,
        r.userAgent,
        JSON.stringify(r.files),
        r.status,
        r.createdAt,
        r.resolvedAt,
        r.resolution,
      ],
    );
  }

  /** The deliveries as one JSON text parameter: every client sends text the same way. */
  #entriesJson(entries: readonly OutboxEntry[]): string {
    return JSON.stringify(
      entries.map((e) => ({ event_id: e.eventId, publisher: e.publisher, type: e.type, payload: e.payload, created_at: iso(e.createdAt) })),
    );
  }

  #insertEntries(from: string, param: number): string {
    return `INSERT INTO ${this.#outbox} (event_id, publisher, report_id, type, payload, next_attempt_at, created_at)
       SELECT e.event_id, e.publisher, ${from}.id, e.type, e.payload, e.created_at, e.created_at
       FROM ${from}, json_to_recordset($${param}::text::json) AS e(event_id text, publisher text, type text, payload text, created_at timestamptz)`;
  }

  /** @experimental */
  async saveWithEvents(r: FeedbackReport, entries: readonly OutboxEntry[]): Promise<void> {
    if (entries.length === 0) return this.save(r);
    // One statement: the report and its deliveries are written together or not at all.
    await this.#db.query(
      `WITH r AS (
         INSERT INTO ${this.#table} (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9, $10::timestamptz, $11::timestamptz, $12)
         RETURNING id)
       ${this.#insertEntries("r", 13)}`,
      [
        r.id,
        r.category,
        r.message,
        r.contactEmail,
        r.page,
        r.reporterId,
        r.userAgent,
        JSON.stringify(r.files),
        r.status,
        r.createdAt,
        r.resolvedAt,
        r.resolution,
        this.#entriesJson(entries),
      ],
    );
  }

  /**
   * Optimistic: reads the status and change count, then updates only if neither moved, in the same
   * statement as the deliveries, so the previous status and the sequence are exact. @experimental
   */
  async setStatusWithEvents(
    id: string,
    status: FeedbackStatus,
    resolution: string | null,
    entries: (change: StatusChange) => readonly OutboxEntry[],
  ): Promise<boolean> {
    if (!FEEDBACK_STATUSES.includes(status)) throw new RangeError(`status must be one of ${FEEDBACK_STATUSES.join(", ")}`);
    for (let attempt = 0; attempt < 10; attempt++) {
      const { rows } = await this.#db.query(`SELECT status, status_change_count FROM ${this.#table} WHERE id = $1`, [id]);
      const current = rows[0];
      if (!current) return false;
      const previousStatus = current.status as FeedbackStatus;
      const count = Number(current.status_change_count ?? 0);
      const changedAt = new Date();
      const written = entries({ reportId: id, previousStatus, status, resolution, changedAt, sequence: count + 1 });
      const update = `UPDATE ${this.#table}
         SET status = $2, resolution = $3, resolved_at = $4::timestamptz, status_change_count = $5
         WHERE id = $1 AND status = $6 AND status_change_count = $7
         RETURNING id`;
      const params = [
        id,
        status,
        resolution,
        isOpenStatus(status) ? null : changedAt,
        written.length > 0 ? count + 1 : count,
        previousStatus,
        count,
      ];
      const { rowCount } =
        written.length === 0
          ? await this.#db.query(update, params)
          : await this.#db.query(`WITH u AS (${update}) ${this.#insertEntries("u", 8)}`, [...params, this.#entriesJson(written)]);
      if ((rowCount ?? 0) > 0) return true;
    }
    throw new Error(`The status of report ${id} kept changing underneath; try again.`);
  }

  /**
   * Leases due deliveries with FOR UPDATE SKIP LOCKED, so concurrent relays each take different
   * rows and never wait on each other. @experimental
   */
  async claimPending(publisher: string, limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]> {
    const { rows } = await this.#db.query(
      `UPDATE ${this.#outbox} AS o SET attempts = o.attempts + 1, locked_until = $4::timestamptz, lease = $5
       FROM (
         SELECT event_id, publisher FROM ${this.#outbox}
         WHERE publisher = $1 AND state = 'pending' AND next_attempt_at <= $2::timestamptz AND locked_until <= $2::timestamptz
         ORDER BY created_at, event_id
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       ) AS due
       WHERE o.event_id = due.event_id AND o.publisher = due.publisher
       RETURNING o.event_id, o.publisher, o.type, o.report_id, o.payload, o.created_at, o.attempts, o.lease`,
      [publisher, now, limit, new Date(now.getTime() + leaseMs), crypto.randomUUID()],
    );
    return rows
      .map((row) => ({
        eventId: String(row.event_id),
        publisher: String(row.publisher),
        type: String(row.type),
        reportId: String(row.report_id),
        payload: String(row.payload),
        createdAt: date(row.created_at) as Date,
        attempts: Number(row.attempts),
        lease: String(row.lease),
      }))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.eventId.localeCompare(b.eventId));
  }

  /** Updates the delivery only while it is pending under `lease`. */
  async #markLeased(eventId: string, publisher: string, lease: string, set: string, values: unknown[]): Promise<boolean> {
    const { rowCount } = await this.#db.query(
      `UPDATE ${this.#outbox} SET ${set}, locked_until = '${EPOCH}', lease = NULL
       WHERE event_id = $1 AND publisher = $2 AND state = 'pending' AND lease = $3`,
      [eventId, publisher, lease, ...values],
    );
    return (rowCount ?? 0) > 0;
  }

  /** @experimental */
  async markDelivered(eventId: string, publisher: string, lease: string, at: Date): Promise<boolean> {
    return this.#markLeased(
      eventId,
      publisher,
      lease,
      "state = 'delivered', delivered_at = $4::timestamptz, next_attempt_at = NULL, last_error = NULL",
      [at],
    );
  }

  /** @experimental */
  async markFailed(eventId: string, publisher: string, lease: string, error: string, nextAttemptAt: Date): Promise<boolean> {
    return this.#markLeased(eventId, publisher, lease, "next_attempt_at = $4::timestamptz, last_error = $5", [nextAttemptAt, error]);
  }

  /** @experimental */
  async markDead(eventId: string, publisher: string, lease: string, error: string, at: Date): Promise<boolean> {
    return this.#markLeased(
      eventId,
      publisher,
      lease,
      "state = 'dead', dead_at = $4::timestamptz, next_attempt_at = NULL, last_error = $5",
      [at, error],
    );
  }

  /** @experimental */
  async release(eventId: string, publisher: string, lease: string): Promise<boolean> {
    return this.#markLeased(eventId, publisher, lease, "attempts = attempts - 1", []);
  }

  /** @experimental */
  async redrive(filter: RedriveFilter, now: Date): Promise<number> {
    const { rowCount } = await this.#db.query(
      `UPDATE ${this.#outbox} SET state = 'pending', attempts = 0, next_attempt_at = $3::timestamptz, locked_until = '${EPOCH}', dead_at = NULL
       WHERE state = 'dead' AND ($1::text IS NULL OR publisher = $1::text) AND ($2::text IS NULL OR event_id = $2::text)`,
      [filter.publisher ?? null, filter.eventId ?? null, now],
    );
    return rowCount ?? 0;
  }

  /** @experimental */
  async purgeDelivered(before: Date): Promise<number> {
    const { rowCount } = await this.#db.query(`DELETE FROM ${this.#outbox} WHERE state = 'delivered' AND delivered_at < $1::timestamptz`, [
      before,
    ]);
    return rowCount ?? 0;
  }

  /** @experimental */
  async outboxStats(publisher: string): Promise<OutboxStats> {
    const { rows } = await this.#db.query(
      `SELECT state, count(*)::int AS n, min(created_at) AS oldest FROM ${this.#outbox}
       WHERE publisher = $1 AND state IN ('pending', 'dead') GROUP BY state`,
      [publisher],
    );
    const pending = rows.find((r) => r.state === "pending");
    const dead = rows.find((r) => r.state === "dead");
    return { pending: Number(pending?.n ?? 0), dead: Number(dead?.n ?? 0), oldestPendingAt: pending ? date(pending.oldest) : null };
  }

  async list(options: ListOptions = {}): Promise<FeedbackReport[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const { rows } = options.status
      ? await this.#db.query(`SELECT * FROM ${this.#table} WHERE status = $1 ORDER BY created_at DESC LIMIT $2`, [options.status, limit])
      : await this.#db.query(`SELECT * FROM ${this.#table} ORDER BY created_at DESC LIMIT $1`, [limit]);
    return rows.map(toReport);
  }

  async find(idOrPrefix: string): Promise<FeedbackReport | null> {
    const prefix = toIdPrefix(idOrPrefix);
    if (!prefix) return null;
    const { rows } = await this.#db.query(`SELECT * FROM ${this.#table} WHERE id::text LIKE $1 LIMIT 2`, [`${prefix}%`]);
    return rows.length === 1 && rows[0] ? toReport(rows[0]) : null;
  }

  async setStatus(id: string, status: FeedbackStatus, resolution: string | null = null): Promise<boolean> {
    if (!FEEDBACK_STATUSES.includes(status)) throw new RangeError(`status must be one of ${FEEDBACK_STATUSES.join(", ")}`);
    // With events off there is nothing to number, so this needs neither the change count nor the
    // outbox, and works on a table the events migration has not reached.
    const { rowCount } = await this.#db.query(
      `UPDATE ${this.#table} SET status = $2, resolution = $3, resolved_at = CASE WHEN $2 IN ('new', 'in_progress') THEN NULL ELSE now() END WHERE id = $1`,
      [id, status, resolution],
    );
    return rowCount === 1;
  }

  async anonymizeReporter(reporterId: string): Promise<{ reports: number; fileKeys: string[] }> {
    // Without the outbox table (events never set up) there are no events to scrub, and account
    // deletion must not fail for it.
    const { rows: outbox } = await this.#db.query("SELECT to_regclass($1) IS NOT NULL AS present", [this.#outbox]);
    const events = outbox[0]?.present === true;
    // Events first: once the reports forget their reporter, nothing finds these events by reporter
    // again, so a failure here must leave the reports as they were for a retry to find.
    if (events) await this.#anonymizeEvents(`SELECT id FROM ${this.#table} WHERE reporter_id = $1`, reporterId);
    // The CTE reads the file lists before the update clears them. One statement is one transaction:
    // with filesTable, the files go in it too, or nothing changes.
    const deleteFiles = this.#filesTable ? `, gone AS (DELETE FROM ${this.#filesTable} WHERE report_id IN (SELECT id FROM old))` : "";
    const { rows } = await this.#db.query(
      `WITH old AS (SELECT id, files FROM ${this.#table} WHERE reporter_id = $1 FOR UPDATE)${deleteFiles}
       UPDATE ${this.#table} AS t SET reporter_id = NULL, contact_email = NULL, user_agent = NULL, files = '[]'::jsonb
       FROM old WHERE t.id = old.id
       RETURNING old.id AS id, old.files AS files`,
      [reporterId],
    );
    const fileKeys = rows.flatMap((row) => parseFiles(row.files).map((f) => f.key));
    // Again, for events written between the two statements.
    if (events && rows.length > 0) {
      await this.#anonymizeEvents(
        "SELECT value::uuid FROM json_array_elements_text($1::text::json)",
        JSON.stringify(rows.map((row) => String(row.id))),
      );
    }
    return { reports: rows.length, fileKeys };
  }

  /**
   * Events still in the outbox for the reports `reports` selects (with `$1` = `param`) lose the
   * same fields. Separate statements: the payloads are rebuilt in the same canonical form both
   * languages write, which SQL cannot do. Running it again is harmless.
   */
  async #anonymizeEvents(reports: string, param: string): Promise<void> {
    const { rows } = await this.#db.query(`SELECT event_id, publisher, payload FROM ${this.#outbox} WHERE report_id IN (${reports})`, [
      param,
    ]);
    if (rows.length === 0) return;
    const scrubbed = rows.map((row) => ({
      event_id: row.event_id,
      publisher: row.publisher,
      payload: anonymizeEventJson(String(row.payload)),
    }));
    await this.#db.query(
      `UPDATE ${this.#outbox} AS o SET payload = s.payload
       FROM json_to_recordset($1::text::json) AS s(event_id text, publisher text, payload text)
       WHERE o.event_id = s.event_id AND o.publisher = s.publisher`,
      [JSON.stringify(scrubbed)],
    );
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

export interface PostgresFileStoreOptions {
  /** Default "feedback_files". */
  table?: string;
}

/**
 * Files as `bytea` rows, for apps with no object storage. Fine for the contract's limits (under
 * 10 MiB a report); for heavy use prefer S3 or Azure Blob.
 */
export class PostgresFileStore implements FileStore {
  readonly #db: Queryable;
  readonly #table: string;

  constructor(db: Queryable, options: PostgresFileStoreOptions = {}) {
    this.#db = db;
    this.#table = identifier(options.table ?? "feedback_files");
  }

  schemaSql(): string {
    return `CREATE TABLE IF NOT EXISTS ${this.#table} (
  key text PRIMARY KEY,
  report_id uuid NOT NULL,
  content_type text NOT NULL,
  size integer NOT NULL,
  bytes bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);`;
  }

  async ensureSchema(): Promise<void> {
    await this.#db.query(this.schemaSql());
  }

  async save(reportId: string, files: readonly AcceptedFile[]): Promise<StoredFile[]> {
    const stored: StoredFile[] = [];
    for (const [i, file] of files.entries()) {
      const key = `${reportId}/${i + 1}.${file.extension}`;
      await this.#db.query(`INSERT INTO ${this.#table} (key, report_id, content_type, size, bytes) VALUES ($1, $2, $3, $4, $5)`, [
        key,
        reportId,
        file.contentType,
        file.bytes.length,
        Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength),
      ]);
      stored.push({ key, contentType: file.contentType, size: file.bytes.length });
    }
    return stored;
  }

  async read(key: string): Promise<Uint8Array | null> {
    const { rows } = await this.#db.query(`SELECT bytes FROM ${this.#table} WHERE key = $1`, [key]);
    const bytes = rows[0]?.bytes as Buffer | undefined;
    return bytes ? new Uint8Array(bytes) : null;
  }

  async delete(keys: readonly string[]): Promise<void> {
    if (keys.length) await this.#db.query(`DELETE FROM ${this.#table} WHERE key = ANY($1)`, [keys]);
  }
}
