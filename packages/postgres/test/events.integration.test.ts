/**
 * The PostgreSQL outbox beyond the shared conformance suite: atomicity, upgrading an existing
 * table, exact payload bytes, relays racing on one table, and the restart test through HTTP.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createFeedbackHandler,
  type EventPublisher,
  type OutboxEvent,
  REPORT_CREATED,
  REPORT_STATUS_CHANGED,
  relayOnce,
  startEventRelay,
  withEvents,
} from "@earful-dev/core";
import { RecordingPublisher, silentLogger } from "@earful-dev/core/testing";
import { createdPayload, entry, report, services, uniqueName } from "@earful-dev/test-support";
import pg from "pg";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { fromPostgresJs, PostgresFeedbackStore } from "../src/index.js";

const pool = new pg.Pool({ connectionString: services.postgresUrl, max: 8 });
const sql = postgres(services.postgresUrl, { max: 4, onnotice: () => {} });
const tables: string[] = [];
afterAll(async () => {
  for (const table of tables) await pool.query(`DROP TABLE IF EXISTS ${table}_outbox, ${table}`);
  await pool.end();
  await sql.end();
});

async function fresh(db: ConstructorParameters<typeof PostgresFeedbackStore>[0] = pool) {
  const table = uniqueName("ev_reports");
  tables.push(table);
  const store = new PostgresFeedbackStore(db, { table });
  await store.ensureSchema();
  return { store, table };
}

const until = async (done: () => boolean | Promise<boolean>, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await done()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
};

describe("PostgreSQL outbox", () => {
  it("rolls the report back when its outbox rows cannot be written", async () => {
    const { store } = await fresh();
    const r = report();
    // The same (event, publisher) twice breaks the outbox's primary key, inside the one statement.
    await expect(store.saveWithEvents(r, [entry(r, "hook"), entry(r, "hook")])).rejects.toThrow();
    expect(await store.find(r.id)).toBeNull();
    expect(await store.claimPending("hook", 10, new Date(), 60_000)).toEqual([]);
  });

  it("leaves the status unchanged when its outbox rows cannot be written", async () => {
    const { store } = await fresh();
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
    const { store, table } = await fresh();
    const reporterId = `user-${crypto.randomUUID()}`;
    const r = report({ reporterId });
    await store.saveWithEvents(r, [entry(r, "hook", { payload: createdPayload(r) })]);
    // The outbox refuses the scrub on the first attempt.
    await pool.query(`CREATE FUNCTION ${table}_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse BEFORE UPDATE ON ${table}_outbox FOR EACH ROW EXECUTE FUNCTION ${table}_refuse()`);
    await expect(store.anonymizeReporter(reporterId)).rejects.toThrow(/refused/);
    await pool.query(`DROP TRIGGER refuse ON ${table}_outbox; DROP FUNCTION ${table}_refuse()`);
    expect(await store.anonymizeReporter(reporterId)).toMatchObject({ reports: 1 });
    const [claimed] = await store.claimPending("hook", 1, new Date(), 60_000);
    expect(JSON.parse(claimed!.payload).data).toMatchObject({ reporterId: null, contactEmail: null });
  });

  it("keeps setStatus and anonymizeReporter working on a table from before events, migration not run", async () => {
    const table = uniqueName("ev_unmigrated");
    tables.push(table);
    await pool.query(`CREATE TABLE ${table} (
      id uuid PRIMARY KEY, category text NOT NULL, message text NOT NULL, contact_email text, page text, reporter_id text,
      user_agent text, files jsonb NOT NULL DEFAULT '[]'::jsonb, status text NOT NULL DEFAULT 'new',
      created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz, resolution text)`);
    const store = new PostgresFeedbackStore(pool, { table });
    const r = report({ reporterId: "leaving" });
    await store.save(r);
    expect(await store.setStatus(r.id, "addressed", "fixed")).toBe(true);
    expect(await store.find(r.id)).toMatchObject({ status: "addressed", resolution: "fixed" });
    expect(await store.anonymizeReporter("leaving")).toMatchObject({ reports: 1 });
    expect(await store.find(r.id)).toMatchObject({ reporterId: null, contactEmail: null });
  });

  it("upgrades a table made before events existed", async () => {
    const table = uniqueName("ev_old");
    tables.push(table);
    await pool.query(`CREATE TABLE ${table} (
      id uuid PRIMARY KEY, category text NOT NULL, message text NOT NULL, contact_email text, page text, reporter_id text,
      user_agent text, files jsonb NOT NULL DEFAULT '[]'::jsonb, status text NOT NULL DEFAULT 'new',
      created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz, resolution text)`);
    const old = report();
    await pool.query(`INSERT INTO ${table} (id, category, message) VALUES ($1, 'bug', 'from before')`, [old.id]);
    const store = new PostgresFeedbackStore(pool, { table });
    await store.ensureSchema();
    const hook = new RecordingPublisher("hook");
    const eventing = withEvents(store, { source: "https://shop.example", publishers: [hook] });
    expect(await eventing.setStatus(old.id, "addressed", "fixed")).toBe(true);
    await relayOnce({ store, publishers: [hook] });
    expect(hook.events.map((e) => e.id)).toEqual([`${old.id}:${REPORT_STATUS_CHANGED}:1`]);
  });

  it("keeps the payload's bytes exactly, through pg and postgres.js", async () => {
    const golden = readFileSync(join(import.meta.dirname, "../../../contract/events/golden/report.created.json"), "utf8");
    for (const db of [pool, fromPostgresJs(sql)]) {
      const { store } = await fresh(db);
      const r = report();
      await store.saveWithEvents(r, [entry(r, "hook", { payload: golden })]);
      const [claimed] = await store.claimPending("hook", 1, new Date(), 60_000);
      expect(claimed?.payload).toBe(golden);
    }
  });

  it("lets two relays race on one table without sending an event twice within its lease", async () => {
    const { store } = await fresh();
    const sent: string[] = [];
    // Slow enough that both relays are claiming while the other is publishing.
    const publisher: EventPublisher = {
      name: "race",
      publish: async (e: OutboxEvent) => {
        sent.push(e.id);
        await new Promise((r) => setTimeout(r, 5));
      },
    };
    const eventing = withEvents(store, { source: "https://shop.example", publishers: [publisher] });
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const r = report();
      await eventing.save(r);
      ids.push(`${r.id}:${REPORT_CREATED}:1`);
    }
    const options = { store, publishers: [publisher], batchSize: 5, intervalMs: 5, logger: silentLogger };
    const a = startEventRelay(options);
    const b = startEventRelay(options);
    await until(async () => (await store.outboxStats("race")).pending === 0);
    await Promise.all([a.stop(), b.stop()]);
    expect([...sent].sort()).toEqual([...ids].sort());
  });

  it("delivers every event exactly once per publisher across a relay restart while the targets were down", async () => {
    for (const db of [pool, fromPostgresJs(sql)]) {
      const hook = new RecordingPublisher("hook");
      const desk = new RecordingPublisher("desk", true);
      hook.down = true;
      desk.down = true;
      const { store: raw, table } = await fresh(db);
      const publishers = [hook, desk];
      const store = withEvents(raw, { source: "https://shop.example", publishers });
      const handler = createFeedbackHandler({ store, logger: silentLogger, rateLimiter: false });
      // maxAttempts is out of reach: how many attempts fit in the outage depends on the machine.
      const relayOptions = {
        store,
        publishers,
        intervalMs: 10,
        backoffBaseMs: 10,
        backoffMaxMs: 40,
        maxAttempts: 1_000,
        logger: silentLogger,
      };

      // 1. The targets are down. 2. Reports arrive over HTTP, and one is triaged.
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
      // Wait until the outage has actually been met: every delivery tried and failed at least once.
      await until(async () => {
        const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ${table}_outbox WHERE attempts = 0 OR last_error IS NULL`);
        return rows[0]?.n === 0;
      });
      expect(hook.events).toHaveLength(0);

      // 3. The relay stops and a new one starts. 4. The targets come back.
      await first.stop();
      const second = startEventRelay(relayOptions);
      hook.down = false;
      desk.down = false;
      await until(async () => (await raw.outboxStats("hook")).pending === 0 && (await raw.outboxStats("desk")).pending === 0);
      await second.stop();

      // 5. Exactly once per publisher, by id.
      const expected = [...ids.map((id) => `${id}:${REPORT_CREATED}:1`), `${ids[0]}:${REPORT_STATUS_CHANGED}:1`].sort();
      expect(hook.events.map((e) => e.id).sort()).toEqual(expected);
      expect(desk.events.map((e) => e.id).sort()).toEqual(expected);
      expect(JSON.parse(desk.events.find((e) => e.type === REPORT_CREATED)!.json).data.contactEmail).toBe("me@example.com");
      expect(JSON.parse(hook.events.find((e) => e.type === REPORT_CREATED)!.json).data).not.toHaveProperty("contactEmail");
    }
  });
});
