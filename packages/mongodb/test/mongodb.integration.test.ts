import { report, services, triageStoreConformance, uniqueName } from "@feedback-relay/test-support";
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { MongoFeedbackStore } from "../src/index.js";

const client = new MongoClient(services.mongoUrl, { serverSelectionTimeoutMS: 5000 });
const db = client.db(uniqueName("feedback_relay_test"));

afterAll(async () => {
  await db.dropDatabase();
  await client.close();
});

triageStoreConformance("MongoFeedbackStore", async () => new MongoFeedbackStore(db, { collection: uniqueName("reports") }));

describe("MongoDB specifics", () => {
  it("stores the id as a string _id in the shared document shape", async () => {
    const store = new MongoFeedbackStore(db, { collection: uniqueName("reports") });
    const r = report();
    await store.save(r);
    const raw = await store.collection.findOne({ _id: r.id });
    expect(raw).toMatchObject({ _id: r.id, contactEmail: "person@example.com", status: "new" });
    expect(raw?.createdAt).toBeInstanceOf(Date);
  });

  it("creates the triage index, idempotently", async () => {
    const store = new MongoFeedbackStore(db, { collection: uniqueName("reports") });
    await store.ensureIndexes();
    await store.ensureIndexes();
    const names = (await store.collection.indexes()).map((i) => i.name);
    expect(names).toContain("status_createdAt");
  });
});
