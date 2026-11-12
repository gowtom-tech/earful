import type { Db } from "mongodb";
import { describe, expect, it } from "vitest";
import { MongoFeedbackStore } from "../src/index.js";

// No database: every refusal happens before a query is built, so a collection that fails any call
// proves nothing reached MongoDB.
const untouchable = new Proxy({}, { get: () => () => Promise.reject(new Error("the query reached MongoDB")) });
const db = { collection: () => untouchable } as unknown as Db;
const operator = { $ne: null } as unknown as string;

describe("MongoFeedbackStore refuses ids that are not strings (operator injection)", () => {
  const store = new MongoFeedbackStore(db);

  it.each([
    ["anonymizeReporter", "reporterId", () => store.anonymizeReporter(operator)],
    ["setStatus", "id", () => store.setStatus(operator, "dismissed")],
    ["setStatusWithEvents", "id", () => store.setStatusWithEvents(operator, "dismissed", null, () => [])],
    ["redrive by event", "eventId", () => store.redrive({ eventId: operator }, new Date())],
    ["redrive by publisher", "publisher", () => store.redrive({ publisher: operator }, new Date())],
  ])("%s", async (_name, field, call) => {
    await expect(call()).rejects.toThrow(`${field} must be a string`);
  });
});
