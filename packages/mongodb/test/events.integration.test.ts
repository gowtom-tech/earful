/**
 * The events path end to end on a real database: reports submitted over HTTP while the target is
 * down, the relay restarted (a deploy), then the target back. Every event arrives exactly once per
 * publisher, by id.
 */
import { createFeedbackHandler, REPORT_CREATED, REPORT_STATUS_CHANGED, startEventRelay, withEvents } from "@earful-dev/core";
import { RecordingPublisher, silentLogger } from "@earful-dev/core/testing";
import { services, uniqueName } from "@earful-dev/test-support";
import { MongoClient } from "mongodb";
import { afterAll, expect, it } from "vitest";
import { MongoFeedbackStore } from "../src/index.js";

const client = new MongoClient(services.mongoUrl, { serverSelectionTimeoutMS: 5000 });
const db = client.db(uniqueName("earful_events"));
afterAll(async () => {
  await db.dropDatabase();
  await client.close();
});

const waitFor = async (done: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
};

it("delivers every event exactly once per publisher across a relay restart while the target was down", async () => {
  const hook = new RecordingPublisher("hook");
  const desk = new RecordingPublisher("desk", true);
  hook.down = true;
  desk.down = true;
  const raw = new MongoFeedbackStore(db, { collection: uniqueName("reports") });
  await raw.ensureIndexes();
  const publishers = [hook, desk];
  const store = withEvents(raw, { source: "https://shop.example", publishers });
  const handler = createFeedbackHandler({ store, logger: silentLogger, rateLimiter: false });
  // maxAttempts is out of reach: how many attempts fit in the outage depends on the machine.
  const relayOptions = { store, publishers, intervalMs: 10, backoffBaseMs: 10, backoffMaxMs: 40, maxAttempts: 1_000, logger: silentLogger };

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
  const deadline = Date.now() + 10_000;
  while (
    (await raw.collection.countDocuments({ outbox: { $elemMatch: { $or: [{ attempts: 0 }, { lastError: null }] } } })) > 0 &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(hook.events).toHaveLength(0);

  // 3. The relay stops and a new one starts. 4. The targets come back.
  await first.stop();
  const second = startEventRelay(relayOptions);
  hook.down = false;
  desk.down = false;
  await waitFor(() => hook.events.length >= 6 && desk.events.length >= 6);
  await new Promise((r) => setTimeout(r, 100));
  await second.stop();

  // 5. Exactly once per publisher, by id.
  const expected = [...ids.map((id) => `${id}:${REPORT_CREATED}:1`), `${ids[0]}:${REPORT_STATUS_CHANGED}:1`].sort();
  expect(hook.events.map((e) => e.id).sort()).toEqual(expected);
  expect(desk.events.map((e) => e.id).sort()).toEqual(expected);
  expect(JSON.parse(desk.events.find((e) => e.type === REPORT_CREATED)!.json).data.contactEmail).toBe("me@example.com");
  expect(JSON.parse(hook.events.find((e) => e.type === REPORT_CREATED)!.json).data).not.toHaveProperty("contactEmail");
  expect(await raw.outboxStats("hook")).toEqual({ pending: 0, dead: 0, oldestPendingAt: null });
});
