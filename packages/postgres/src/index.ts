import {
  type AcceptedFile,
  type FeedbackReport,
  type FeedbackStatus,
  type FileStore,
  type ListOptions,
  type StoredFile,
  type TriageStore,
  toIdPrefix,
} from "@earful/core";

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

const STATUSES: readonly FeedbackStatus[] = ["new", "addressed", "dismissed"];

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
}

/**
 * Reports in a PostgreSQL table. Run `ensureSchema()` once (or put `schemaSql()` in your migrations).
 * Implements the triage extras: list, find by short ref, set status, anonymise on account deletion.
 */
export class PostgresFeedbackStore implements TriageStore {
  readonly #db: Queryable;
  readonly #table: string;
  readonly #filesTable: string | null;

  constructor(db: Queryable, options: PostgresFeedbackStoreOptions = {}) {
    this.#db = db;
    this.#table = identifier(options.table ?? "feedback_reports");
    this.#filesTable = options.filesTable ? identifier(options.filesTable) : null;
  }

  /** The DDL, for migration tools. Idempotent. */
  schemaSql(): string {
    const index = `${this.#table.replace(".", "_")}_status_created_idx`;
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
CREATE INDEX IF NOT EXISTS ${index} ON ${this.#table} (status, created_at DESC);`;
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
    if (!STATUSES.includes(status)) throw new RangeError(`status must be one of ${STATUSES.join(", ")}`);
    const { rowCount } = await this.#db.query(
      `UPDATE ${this.#table} SET status = $2, resolution = $3, resolved_at = CASE WHEN $2 = 'new' THEN NULL ELSE now() END WHERE id = $1`,
      [id, status, resolution],
    );
    return rowCount === 1;
  }

  async anonymizeReporter(reporterId: string): Promise<{ reports: number; fileKeys: string[] }> {
    // The CTE reads the file lists before the update clears them. One statement is one transaction:
    // with filesTable, the files go in it too, or nothing changes.
    const deleteFiles = this.#filesTable ? `, gone AS (DELETE FROM ${this.#filesTable} WHERE report_id IN (SELECT id FROM old))` : "";
    const { rows } = await this.#db.query(
      `WITH old AS (SELECT id, files FROM ${this.#table} WHERE reporter_id = $1 FOR UPDATE)${deleteFiles}
       UPDATE ${this.#table} AS t SET reporter_id = NULL, contact_email = NULL, user_agent = NULL, files = '[]'::jsonb
       FROM old WHERE t.id = old.id
       RETURNING old.files AS files`,
      [reporterId],
    );
    const fileKeys = rows.flatMap((row) => parseFiles(row.files).map((f) => f.key));
    return { reports: rows.length, fileKeys };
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
