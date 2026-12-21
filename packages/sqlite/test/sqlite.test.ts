import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createFeedbackHandler,
  type EventPublisher,
  inlineDispatcher,
  type OutboxEvent,
  REPORT_CREATED,
  REPORT_STATUS_CHANGED,
  relayOnce,
  startEventRelay,
  withEvents,
} from "@earful-dev/core";
import { RecordingNotifier, RecordingPublisher, sampleFile, silentLogger } from "@earful-dev/core/testing";
import {
  createdPayload,
  entry,
  fileStoreConformance,
  outboxStoreConformance,
  report,
  triageStoreConformance,
} from "@earful-dev/test-support";
import { afterAll, describe, expect, it } from "vitest";
import { type SqliteDatabase, SqliteFeedbackStore, SqliteFileStore } from "../src/index.js";

const dbs: DatabaseSync[] = [];
const tempDirs: string[] = [];

function openDb(path = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(path);
  dbs.push(db);
  return db;
}

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "earful-sqlite-"));
  tempDirs.push(dir);
  return join(dir, "feedback.db");
}

async function freshStore() {
  const store = new SqliteFeedbackStore(openDb());
  await store.ensureSchema();
  return store;
}

async function freshFiles() {
  const files = new SqliteFileStore(openDb());
  await files.ensureSchema();
  return files;
}

async function freshPair() {
  const db = openDb();
  const store = new SqliteFeedbackStore(db, { filesTable: "feedback_files" });
  const files = new SqliteFileStore(db);
  await store.ensureSchema();
  await files.ensureSchema();
  return { db, store, files };
}

const until = async (done: () => boolean | Promise<boolean>, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await done()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
};

afterAll(() => {
  for (const db of dbs) {
    try {
      db.close();
    } catch {
      // Ignore already closed test databases.
    }
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

triageStoreConformance("SqliteFeedbackStore", freshStore);
outboxStoreConformance("SqliteFeedbackStore", freshStore);
fileStoreConformance("SqliteFileStore", freshFiles);

describe("SQLite end to end", () => {
  it("ensureSchema is idempotent and configures pragmas for both stores", async () => {
    const db = openDb(makeTempDbPath());
    const store = new SqliteFeedbackStore(db, { busyTimeoutMs: 4321 });
    await store.ensureSchema();
    await expect(store.ensureSchema()).resolves.toBeUndefined();
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 4321 });
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });

    const fileDb = openDb(makeTempDbPath());
    const files = new SqliteFileStore(fileDb, { busyTimeoutMs: 0 });
    await files.ensureSchema();
    expect(fileDb.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(fileDb.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 0 });
    expect(fileDb.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  });

  it("refuses unsafe table names and invalid busy timeouts", () => {
    const db = openDb();
    expect(() => new SqliteFeedbackStore(db, { table: "x; DROP TABLE users" })).toThrow();
    expect(() => new SqliteFeedbackStore(db, { filesTable: "a.b" })).toThrow();
    expect(() => new SqliteFeedbackStore(db, { outboxTable: "1bad" })).toThrow();
    expect(() => new SqliteFeedbackStore(db, { busyTimeoutMs: -1 })).toThrow(RangeError);
    expect(() => new SqliteFileStore(db, { table: "x; DROP TABLE users" })).toThrow();
    expect(() => new SqliteFileStore(db, { busyTimeoutMs: 1.5 })).toThrow(RangeError);
  });

  it("rejects invalid statuses", async () => {
    const store = await freshStore();
    const r = report();
    await store.save(r);
    await expect(store.setStatus(r.id, "invalid" as never)).rejects.toThrow(RangeError);
    await expect(store.setStatusWithEvents(r.id, "invalid" as never, null, () => [])).rejects.toThrow(RangeError);
  });

  it("stores the file list as a JSON array and reads Buffer blobs as Uint8Array", async () => {
    const { db, store, files } = await freshPair();
    const id = crypto.randomUUID();
    const stored = await files.save(id, [{ index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: sampleFile("png") }]);
    await store.save(report({ id, files: stored, reporterId: "r1" }));

    const row = db
      .prepare("SELECT json_type(files) AS type, json_extract(files, '$[0].key') AS key FROM feedback_reports WHERE id = ?")
      .get(id);
    expect(row).toEqual({ type: "array", key: `${id}/1.png` });

    // Simulate a better-sqlite3 driver returning Buffer instead of plain Uint8Array.
    const rawBytes = Buffer.from([1, 2, 3, 4]);
    const bufferDb: SqliteDatabase = {
      exec() {},
      prepare() {
        return {
          run: () => ({ changes: 0 }),
          get: () => ({ bytes: rawBytes }),
          all: () => [],
        };
      },
    };
    const read = await new SqliteFileStore(bufferDb).read("any/1.png");
    expect(read).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(read)).toBe(false);
    expect(read).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it("deletes more than 500 file keys in chunks", async () => {
    const files = await freshFiles();
    const id = crypto.randomUUID();
    const keys: string[] = [];
    const batch = Array.from({ length: 520 }, (_, i) => {
      keys.push(`${id}/${i + 1}.png`);
      return { index: i, kind: "png" as const, contentType: "image/png", extension: "png", bytes: new Uint8Array([i & 255]) };
    });
    await files.save(id, batch);
    expect(await files.read(keys[0]!)).toEqual(new Uint8Array([0]));
    expect(await files.read(keys[519]!)).toEqual(new Uint8Array([519 & 255]));
    await files.delete(keys);
    expect(await files.read(keys[0]!)).toBeNull();
    expect(await files.read(keys[519]!)).toBeNull();
  });

  it("stores a multipart report with its files through the handler", async () => {
    const { store, files } = await freshPair();
    const handler = createFeedbackHandler({
      store,
      files,
      notifiers: [new RecordingNotifier()],
      dispatcher: inlineDispatcher,
      logger: silentLogger,
      rateLimiter: false,
    });
    const form = new FormData();
    form.append("message", "stored in sqlite");
    form.append("contactEmail", "me@example.com");
    form.append("files", new Blob([sampleFile("png", 5000) as BlobPart]));
    const res = await handler(new Request("http://app.test/api/feedback", { method: "POST", body: form }));
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    const saved = await store.find(id);
    expect(saved).toMatchObject({
      message: "stored in sqlite",
      contactEmail: "me@example.com",
      files: [{ key: `${id}/1.png`, size: 5000 }],
    });
    expect((await files.read(`${id}/1.png`))?.length).toBe(5000);
  });
});

describe("anonymizeReporter with filesTable", () => {
  async function saveWithFile(store: SqliteFeedbackStore, files: SqliteFileStore, reporterId: string) {
    const id = crypto.randomUUID();
    const stored = await files.save(id, [{ index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: sampleFile("png") }]);
    await store.save(
      report({
        id,
        message: "with a picture",
        contactEmail: "me@example.com",
        reporterId,
        userAgent: "Firefox",
        files: stored,
      }),
    );
    return id;
  }

  it("deletes the reporter's file rows in the same transaction as the anonymisation", async () => {
    const { store, files } = await freshPair();
    const mine = await saveWithFile(store, files, "gone");
    const theirs = await saveWithFile(store, files, "staying");
    expect(await store.anonymizeReporter("gone")).toEqual({ reports: 1, fileKeys: [`${mine}/1.png`] });
    expect(await files.read(`${mine}/1.png`)).toBeNull();
    expect(await files.read(`${theirs}/1.png`)).not.toBeNull();
    expect(await store.find(mine)).toMatchObject({ reporterId: null, contactEmail: null, userAgent: null, files: [] });
  });

  it("rolls everything back when deleting the files fails, so a retry works", async () => {
    const { db, store, files } = await freshPair();
    const id = await saveWithFile(store, files, "gone");
    db.exec(`CREATE TRIGGER refuse_file_delete BEFORE DELETE ON feedback_files
      BEGIN SELECT RAISE(ABORT, 'storage refuses'); END;`);
    await expect(store.anonymizeReporter("gone")).rejects.toThrow("storage refuses");
    expect(await store.find(id)).toMatchObject({ reporterId: "gone", contactEmail: "me@example.com" });
    expect(await files.read(`${id}/1.png`)).not.toBeNull();

    db.exec("DROP TRIGGER refuse_file_delete;");
    expect((await store.anonymizeReporter("gone")).reports).toBe(1);
    expect(await files.read(`${id}/1.png`)).toBeNull();
  });
});

describe("SQLite outbox", () => {
  it("rolls the report back when its outbox rows cannot be written", async () => {
    const store = await freshStore();
    const r = report();
    // Duplicate (event_id, publisher) violates the outbox primary key inside the transaction.
    await expect(store.saveWithEvents(r, [entry(r, "hook"), entry(r, "hook")])).rejects.toThrow();
    expect(await store.find(r.id)).toBeNull();
    expect(await store.claimPending("hook", 10, new Date(), 60_000)).toEqual([]);
  });

  it("leaves the status unchanged when its outbox rows cannot be written", async () => {
    const store = await freshStore();
    const r = report();
    await store.save(r);
    const twice = (c: { sequence: number }) => {
      const e = entry(r, "hook", { eventId: `${r.id}:${REPORT_STATUS_CHANGED}:${c.sequence}`, type: REPORT_STATUS_CHANGED });
      return [e, e];
    };
    await expect(store.setStatusWithEvents(r.id, "addressed", "x", twice)).rejects.toThrow();
    expect(await store.find(r.id)).toMatchObject({ status: "new", resolution: null });
  });

  it("still removes the reporter from their waiting events when anonymizeReporter is retried after a failure", async () => {
    const db = openDb();
    const store = new SqliteFeedbackStore(db);
    await store.ensureSchema();
    const reporterId = `user-${crypto.randomUUID()}`;
    const r = report({ reporterId });
    await store.saveWithEvents(r, [entry(r, "hook", { payload: createdPayload(r) })]);
    db.exec(`CREATE TRIGGER refuse_outbox_scrub BEFORE UPDATE ON feedback_outbox
      BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
    await expect(store.anonymizeReporter(reporterId)).rejects.toThrow(/refused/);
    // Report must remain intact so a retry finds it.
    expect(await store.find(r.id)).toMatchObject({ reporterId, contactEmail: r.contactEmail });

    db.exec("DROP TRIGGER refuse_outbox_scrub;");
    expect(await store.anonymizeReporter(reporterId)).toMatchObject({ reports: 1 });
    const [claimed] = await store.claimPending("hook", 1, new Date(), 60_000);
    expect(JSON.parse(claimed!.payload).data).toMatchObject({ reporterId: null, contactEmail: null });
  });

  it("keeps setStatus and anonymizeReporter working on a table without an outbox table", async () => {
    const db = openDb();
    db.exec(`CREATE TABLE legacy_reports (
      id TEXT PRIMARY KEY, category TEXT NOT NULL, message TEXT NOT NULL, contact_email TEXT, page TEXT,
      reporter_id TEXT, user_agent TEXT, files TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), resolved_at TEXT, resolution TEXT)`);
    const store = new SqliteFeedbackStore(db, { table: "legacy_reports" });
    const r = report({ reporterId: "leaving" });
    await store.save(r);
    expect(await store.setStatus(r.id, "addressed", "fixed")).toBe(true);
    expect(await store.find(r.id)).toMatchObject({ status: "addressed", resolution: "fixed" });
    expect(await store.anonymizeReporter("leaving")).toMatchObject({ reports: 1 });
    expect(await store.find(r.id)).toMatchObject({ reporterId: null, contactEmail: null });
  });

  it("upgrades a pre-events table when ensureSchema is run", async () => {
    const db = openDb();
    db.exec(`CREATE TABLE old_reports (
      id TEXT PRIMARY KEY, category TEXT NOT NULL, message TEXT NOT NULL, contact_email TEXT, page TEXT,
      reporter_id TEXT, user_agent TEXT, files TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), resolved_at TEXT, resolution TEXT)`);
    const old = report();
    db.prepare("INSERT INTO old_reports (id, category, message) VALUES (?, 'bug', 'from before')").run(old.id);

    const store = new SqliteFeedbackStore(db, { table: "old_reports" });
    await store.ensureSchema();
    const hook = new RecordingPublisher("hook");
    const eventing = withEvents(store, { source: "https://shop.example", publishers: [hook] });
    expect(await eventing.setStatus(old.id, "addressed", "fixed")).toBe(true);
    await relayOnce({ store, publishers: [hook] });
    expect(hook.events.map((e) => e.id)).toEqual([`${old.id}:${REPORT_STATUS_CHANGED}:1`]);
  });

  it("keeps the golden event payload bytes exactly", async () => {
    const golden = readFileSync(join(import.meta.dirname, "../../../contract/events/golden/report.created.json"), "utf8");
    const store = await freshStore();
    const r = report();
    await store.saveWithEvents(r, [entry(r, "hook", { payload: golden })]);
    const [claimed] = await store.claimPending("hook", 1, new Date(), 60_000);
    expect(claimed?.payload).toBe(golden);
  });

  it("lets two relays on separate WAL connections race without sending an event twice within its lease", async () => {
    const dbPath = makeTempDbPath();
    const dbA = openDb(dbPath);
    const dbB = openDb(dbPath);
    const storeA = new SqliteFeedbackStore(dbA);
    const storeB = new SqliteFeedbackStore(dbB);
    await storeA.ensureSchema();
    await storeB.ensureSchema();

    const sent: string[] = [];
    const publisher: EventPublisher = {
      name: "race",
      publish: async (e: OutboxEvent) => {
        sent.push(e.id);
        await new Promise((r) => setTimeout(r, 5));
      },
    };
    const eventing = withEvents(storeA, { source: "https://shop.example", publishers: [publisher] });
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const r = report();
      await eventing.save(r);
      ids.push(`${r.id}:${REPORT_CREATED}:1`);
    }

    const relayA = startEventRelay({ store: storeA, publishers: [publisher], batchSize: 5, intervalMs: 5, logger: silentLogger });
    const relayB = startEventRelay({ store: storeB, publishers: [publisher], batchSize: 5, intervalMs: 5, logger: silentLogger });
    await until(async () => (await storeA.outboxStats("race")).pending === 0);
    await Promise.all([relayA.stop(), relayB.stop()]);
    expect([...sent].sort()).toEqual([...ids].sort());
  });

  it("delivers every event exactly once per publisher across a relay restart while targets were down", async () => {
    const db = openDb(makeTempDbPath());
    const raw = new SqliteFeedbackStore(db);
    await raw.ensureSchema();

    const hook = new RecordingPublisher("hook");
    const desk = new RecordingPublisher("desk", true);
    hook.down = true;
    desk.down = true;
    const publishers = [hook, desk];
    const store = withEvents(raw, { source: "https://shop.example", publishers });
    const handler = createFeedbackHandler({ store, logger: silentLogger, rateLimiter: false });
    const relayOptions = {
      store,
      publishers,
      intervalMs: 10,
      backoffBaseMs: 10,
      backoffMaxMs: 40,
      maxAttempts: 1_000,
      logger: silentLogger,
    };

    const first = startEventRelay(relayOptions);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await handler(
        new Request("http://localhost/api/feedback", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: `report ${i}`, contactEmail: "me@example.com" }),
        }),
      );
      expect(response.status).toBe(202);
      ids.push(((await response.json()) as { id: string }).id);
    }
    await store.setStatus(ids[0]!, "addressed", "fixed");
    await until(() => {
      const row = db.prepare("SELECT COUNT(*) AS n FROM feedback_outbox WHERE attempts = 0 OR last_error IS NULL").get();
      return Number(row?.n) === 0;
    });
    expect(hook.events).toHaveLength(0);

    await first.stop();
    const second = startEventRelay(relayOptions);
    hook.down = false;
    desk.down = false;
    await until(async () => (await raw.outboxStats("hook")).pending === 0 && (await raw.outboxStats("desk")).pending === 0);
    await second.stop();

    const expected = [...ids.map((id) => `${id}:${REPORT_CREATED}:1`), `${ids[0]}:${REPORT_STATUS_CHANGED}:1`].sort();
    expect(hook.events.map((e) => e.id).sort()).toEqual(expected);
    expect(desk.events.map((e) => e.id).sort()).toEqual(expected);
    expect(JSON.parse(desk.events.find((e) => e.type === REPORT_CREATED)!.json).data.contactEmail).toBe("me@example.com");
    expect(JSON.parse(hook.events.find((e) => e.type === REPORT_CREATED)!.json).data).not.toHaveProperty("contactEmail");
  });
});
