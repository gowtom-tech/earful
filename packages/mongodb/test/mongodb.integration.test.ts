import {
  createdPayload,
  entry,
  outboxStoreConformance,
  report,
  services,
  triageStoreConformance,
  uniqueName,
} from "@earful-dev/test-support";
import { type Db, MongoClient } from "mongodb";
// Driver 7 needs MongoDB 4.4 or later; driver 6 still speaks wire version 8 (MongoDB 4.2, Cosmos DB).
import { MongoClient as MongoClient6 } from "mongodb6";
import { afterAll, describe, expect, it } from "vitest";
import { MongoFeedbackStore } from "../src/index.js";

// MongoDB 8 with driver 7, and MongoDB 4.2 (the wire version Azure Cosmos DB for MongoDB speaks)
// with driver 6, the newest that supports it.
for (const [server, connect] of [
  ["MongoDB 8, driver 7", () => new MongoClient(services.mongoUrl, { serverSelectionTimeoutMS: 5000 })],
  ["MongoDB 4.2, driver 6", () => new MongoClient6(services.mongo42Url, { serverSelectionTimeoutMS: 5000 })],
] as const) {
  describe(server, () => {
    const client = connect();
    // The two drivers' types differ only in version details; the store uses what both have.
    const db = client.db(uniqueName("earful_test")) as unknown as Db;
    const fresh = async () => {
      const store = new MongoFeedbackStore(db, { collection: uniqueName("reports") });
      await store.ensureIndexes();
      return store;
    };

    afterAll(async () => {
      await db.dropDatabase();
      await client.close();
    });

    triageStoreConformance("MongoFeedbackStore", fresh);
    outboxStoreConformance("MongoFeedbackStore", fresh);

    describe("MongoDB specifics", () => {
      it("still removes the reporter from their waiting events when anonymizeReporter is retried after a failure", async () => {
        const store = await fresh();
        const reporterId = `user-${crypto.randomUUID()}`;
        const r = report({ reporterId });
        await store.saveWithEvents(r, [entry(r, "hook", { payload: createdPayload(r) })]);
        // For the first attempt, the server refuses any write that leaves a scrubbed event behind.
        const name = store.collection.collectionName;
        await db.command({ collMod: name, validator: { "outbox.payload": { $not: /"reporterId":null/ } } });
        await expect(store.anonymizeReporter(reporterId)).rejects.toThrow();
        await db.command({ collMod: name, validator: {} });
        expect(await store.anonymizeReporter(reporterId)).toMatchObject({ reports: 1 });
        const [claimed] = await store.claimPending("hook", 1, new Date(), 60_000);
        expect(JSON.parse(claimed!.payload).data).toMatchObject({ reporterId: null, contactEmail: null });
      });

      it("stores the id as a string _id in the shared document shape", async () => {
        const store = await fresh();
        const r = report();
        await store.save(r);
        const raw = await store.collection.findOne({ _id: r.id });
        expect(raw).toMatchObject({ _id: r.id, contactEmail: "person@example.com", status: "new" });
        expect(raw?.createdAt).toBeInstanceOf(Date);
      });

      it("creates the triage and outbox indexes, idempotently", async () => {
        const store = await fresh();
        await store.ensureIndexes();
        const names = (await store.collection.indexes()).map((i) => i.name);
        expect(names).toEqual(expect.arrayContaining(["status_createdAt", "outbox_nextAttemptAt", "outbox_state"]));
      });

      it("embeds deliveries in the report document, in the shape .NET writes", async () => {
        const store = await fresh();
        const r = report();
        const createdAt = new Date("2026-11-08T10:00:00.000Z");
        await store.saveWithEvents(r, [
          {
            eventId: `${r.id}:dev.earful.report.created.v1:1`,
            publisher: "hook",
            type: "dev.earful.report.created.v1",
            reportId: r.id,
            payload: "{}",
            createdAt,
          },
        ]);
        const raw = await store.collection.findOne({ _id: r.id });
        expect(Object.keys(raw?.outbox?.[0] ?? {})).toEqual([
          "eventId",
          "publisher",
          "type",
          "payload",
          "state",
          "attempts",
          "nextAttemptAt",
          "lockedUntil",
          "lease",
          "createdAt",
          "deliveredAt",
          "deadAt",
          "lastError",
        ]);
        expect(await store.find(r.id)).toEqual(r);
        const [d] = await store.claimPending("hook", 10, createdAt, 1_000);
        await store.markDelivered(d!.eventId, "hook", d!.lease, createdAt);
        expect((await store.collection.findOne({ _id: r.id }))?.outbox?.[0]).toMatchObject({ state: "delivered", nextAttemptAt: null });
      });

      it("numbers status changes correctly when two land at once", async () => {
        const store = await fresh();
        const r = report();
        await store.save(r);
        const write = (publisher: string) => (c: { sequence: number }) => [
          {
            eventId: `${r.id}:dev.earful.report.status_changed.v1:${c.sequence}`,
            publisher,
            type: "t",
            reportId: r.id,
            payload: "{}",
            createdAt: new Date(0),
          },
        ];
        await Promise.all([
          store.setStatusWithEvents(r.id, "addressed", "a", write("x")),
          store.setStatusWithEvents(r.id, "dismissed", "b", write("x")),
          store.setStatusWithEvents(r.id, "new", null, write("x")),
        ]);
        const ids = (await store.claimPending("x", 10, new Date(), 1_000)).map((d) => d.eventId.split(":").pop()).sort();
        expect(ids).toEqual(["1", "2", "3"]);
      });
    });
  });
}
