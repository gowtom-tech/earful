import { createFeedbackHandler, inlineDispatcher } from "@earful-dev/core";
import { RecordingNotifier, sampleFile, silentLogger } from "@earful-dev/core/testing";
import { fileStoreConformance, outboxStoreConformance, services, triageStoreConformance, uniqueName } from "@earful-dev/test-support";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { fromPostgresJs, PostgresFeedbackStore, PostgresFileStore } from "../src/index.js";

// The same stores, through postgres.js (the client Drizzle and many apps already hold) instead of pg.
const sql = postgres(services.postgresUrl, { max: 4, onnotice: () => {} });
const db = fromPostgresJs(sql);
const tables: string[] = [];

/**
 * A client set up the way drizzle-orm's postgres-js driver leaves the one it is given (its
 * `construct()`): date and time types, json and jsonb pass through unconverted in both directions.
 * Sharing an app's Drizzle pool means meeting exactly this client.
 */
const drizzled = postgres(services.postgresUrl, { max: 2, onnotice: () => {} });
const passThrough = (value: unknown) => value;
const options = drizzled.options as unknown as {
  parsers: Record<string, (v: unknown) => unknown>;
  serializers: Record<string, (v: unknown) => unknown>;
};
for (const type of ["1184", "1082", "1083", "1114", "1182", "1185", "1115", "1231"]) {
  options.parsers[type] = passThrough;
  options.serializers[type] = passThrough;
}
options.serializers["114"] = passThrough;
options.serializers["3802"] = passThrough;

function fresh(client: Parameters<typeof fromPostgresJs>[0], name: string) {
  return {
    async store() {
      const table = uniqueName(`fr_${name}_reports`);
      tables.push(table);
      const store = new PostgresFeedbackStore(fromPostgresJs(client), { table });
      await store.ensureSchema();
      return store;
    },
    async files() {
      const table = uniqueName(`fr_${name}_files`);
      tables.push(table);
      const files = new PostgresFileStore(fromPostgresJs(client), { table });
      await files.ensureSchema();
      return files;
    },
  };
}

const plain = fresh(sql, "pjs");
const freshStore = plain.store;
const freshFiles = plain.files;

afterAll(async () => {
  for (const table of tables) await sql.unsafe(`DROP TABLE IF EXISTS ${table}_outbox, ${table}`);
  await sql.end();
  await drizzled.end();
});

triageStoreConformance("PostgresFeedbackStore over postgres.js", freshStore);
fileStoreConformance("PostgresFileStore over postgres.js", freshFiles);
triageStoreConformance("PostgresFeedbackStore over Drizzle's postgres.js client", fresh(drizzled, "pjsd").store);
outboxStoreConformance("PostgresFeedbackStore over postgres.js", freshStore);
outboxStoreConformance("PostgresFeedbackStore over Drizzle's postgres.js client", fresh(drizzled, "pjsd").store);
fileStoreConformance("PostgresFileStore over Drizzle's postgres.js client", fresh(drizzled, "pjsd").files);

describe("fromPostgresJs", () => {
  it("reports rows and the affected count", async () => {
    const result = await db.query("SELECT $1::int + 1 AS n", [41]);
    expect(result.rows).toEqual([{ n: 42 }]);
    expect(result.rowCount).toBe(1);
  });

  it("runs the multi-statement schema", async () => {
    const store = await freshStore();
    await expect(store.ensureSchema()).resolves.toBeUndefined();
  });

  it.each([
    ["a plain client", sql, "pjs"],
    ["Drizzle's client", drizzled, "pjsd"],
  ] as const)("stores the file list as a JSON array, not a JSON string, through %s", async (_label, client, name) => {
    const store = await fresh(client, name).store();
    const files = await fresh(client, name).files();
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
    const rows = await sql.unsafe(`SELECT jsonb_typeof(files) AS type, files->0->>'key' AS key FROM ${table} WHERE id = $1`, [id]);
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
    form.append("message", "stored through postgres.js");
    form.append("files", new Blob([sampleFile("png", 5000) as BlobPart]));
    const res = await handler(new Request("http://app.test/api/feedback", { method: "POST", body: form }));
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    expect(await store.find(id)).toMatchObject({ files: [{ key: `${id}/1.png`, size: 5000 }] });
    const bytes = await files.read(`${id}/1.png`);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes?.length).toBe(5000);
    await files.delete([`${id}/1.png`]);
    expect(await files.read(`${id}/1.png`)).toBeNull();
  });
});
