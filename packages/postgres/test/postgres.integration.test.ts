import { createFeedbackHandler, inlineDispatcher } from "@earful-dev/core";
import { RecordingNotifier, sampleFile, silentLogger } from "@earful-dev/core/testing";
import { fileStoreConformance, outboxStoreConformance, services, triageStoreConformance, uniqueName } from "@earful-dev/test-support";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { PostgresFeedbackStore, PostgresFileStore } from "../src/index.js";

const pool = new pg.Pool({ connectionString: services.postgresUrl, max: 4 });
const tables: string[] = [];

async function freshStore() {
  const table = uniqueName("fr_reports");
  tables.push(table);
  const store = new PostgresFeedbackStore(pool, { table });
  await store.ensureSchema();
  return store;
}

async function freshFiles() {
  const table = uniqueName("fr_files");
  tables.push(table);
  const files = new PostgresFileStore(pool, { table });
  await files.ensureSchema();
  return files;
}

afterAll(async () => {
  for (const table of tables) await pool.query(`DROP TABLE IF EXISTS ${table}_outbox, ${table}`);
  await pool.end();
});

triageStoreConformance("PostgresFeedbackStore", freshStore);
outboxStoreConformance("PostgresFeedbackStore", freshStore);
fileStoreConformance("PostgresFileStore", freshFiles);

describe("PostgreSQL end to end", () => {
  it("ensureSchema is idempotent", async () => {
    const store = await freshStore();
    await expect(store.ensureSchema()).resolves.toBeUndefined();
  });

  it("refuses unsafe table names", () => {
    expect(() => new PostgresFeedbackStore(pool, { table: "x; DROP TABLE users" })).toThrow();
  });

  it("stores the file list as a JSON array, not a JSON string", async () => {
    const store = await freshStore();
    const files = await freshFiles();
    const id = crypto.randomUUID();
    const stored = await files.save(id, [{ index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: sampleFile("png") }]);
    await store.save({
      id,
      category: "bug",
      message: "typed",
      contactEmail: null,
      page: null,
      reporterId: "r1",
      userAgent: null,
      files: stored,
      status: "new",
      createdAt: new Date(),
      resolvedAt: null,
      resolution: null,
    });
    const table = tables.at(-2);
    const rows = (await pool.query(`SELECT jsonb_typeof(files) AS type, files->0->>'key' AS key FROM ${table} WHERE id = $1`, [id])).rows;
    expect(rows).toEqual([{ type: "array", key: `${id}/1.png` }]);
  });

  it("stores a multipart report with its files through the handler", async () => {
    const store = await freshStore();
    const files = await freshFiles();
    const handler = createFeedbackHandler({
      store,
      files,
      notifiers: [new RecordingNotifier()],
      dispatcher: inlineDispatcher,
      logger: silentLogger,
      rateLimiter: false,
    });
    const form = new FormData();
    form.append("message", "stored in postgres");
    form.append("contactEmail", "me@example.com");
    form.append("files", new Blob([sampleFile("png", 5000) as BlobPart]));
    const res = await handler(new Request("http://app.test/api/feedback", { method: "POST", body: form }));
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    const saved = await store.find(id);
    expect(saved).toMatchObject({
      message: "stored in postgres",
      contactEmail: "me@example.com",
      files: [{ key: `${id}/1.png`, size: 5000 }],
    });
    expect((await files.read(`${id}/1.png`))?.length).toBe(5000);
  });
});

describe("anonymizeReporter with filesTable", () => {
  async function linked() {
    const filesTable = uniqueName("fr_files");
    const reportsTable = uniqueName("fr_reports");
    tables.push(reportsTable, filesTable);
    const files = new PostgresFileStore(pool, { table: filesTable });
    const store = new PostgresFeedbackStore(pool, { table: reportsTable, filesTable });
    await store.ensureSchema();
    await files.ensureSchema();
    return { store, files, filesTable };
  }

  async function report(store: PostgresFeedbackStore, files: PostgresFileStore, reporterId: string) {
    const id = crypto.randomUUID();
    const stored = await files.save(id, [{ index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: sampleFile("png") }]);
    await store.save({
      id,
      category: "bug",
      message: "with a picture",
      contactEmail: "me@example.com",
      page: "/x",
      reporterId,
      userAgent: "Firefox",
      files: stored,
      status: "new",
      createdAt: new Date(),
      resolvedAt: null,
      resolution: null,
    });
    return id;
  }

  it("deletes the reporter's file rows in the same statement as the anonymisation", async () => {
    const { store, files } = await linked();
    const mine = await report(store, files, "gone");
    const theirs = await report(store, files, "staying");
    expect(await store.anonymizeReporter("gone")).toEqual({ reports: 1, fileKeys: [`${mine}/1.png`] });
    expect(await files.read(`${mine}/1.png`)).toBeNull();
    expect(await files.read(`${theirs}/1.png`)).not.toBeNull();
    expect(await store.find(mine)).toMatchObject({ reporterId: null, contactEmail: null, userAgent: null, files: [] });
  });

  it("changes nothing when deleting the files fails, so a retry works", async () => {
    const { store, files, filesTable } = await linked();
    const id = await report(store, files, "gone");
    await pool.query(
      `CREATE FUNCTION ${filesTable}_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'storage refuses'; END $$`,
    );
    await pool.query(`CREATE TRIGGER refuse BEFORE DELETE ON ${filesTable} FOR EACH ROW EXECUTE FUNCTION ${filesTable}_refuse()`);
    await expect(store.anonymizeReporter("gone")).rejects.toThrow("storage refuses");
    expect(await store.find(id)).toMatchObject({ reporterId: "gone", contactEmail: "me@example.com" });
    expect(await files.read(`${id}/1.png`)).not.toBeNull();

    await pool.query(`DROP TRIGGER refuse ON ${filesTable}`);
    await pool.query(`DROP FUNCTION ${filesTable}_refuse()`);
    expect((await store.anonymizeReporter("gone")).reports).toBe(1);
    expect(await files.read(`${id}/1.png`)).toBeNull();
  });
});
