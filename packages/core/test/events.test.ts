import { report } from "@earful-dev/test-support";
import { describe, expect, it } from "vitest";
import {
  anonymizeEventJson,
  eventId,
  REPORT_CREATED,
  REPORT_STATUS_CHANGED,
  type ReportEvent,
  reportCreatedEvent,
  reportStatusChangedEvent,
  serializeEvent,
} from "../src/events.js";
import { isOutboxStore, withEvents } from "../src/outbox.js";
import { MemoryFeedbackStore, RecordingPublisher } from "../src/testing.js";
import type { FeedbackStore } from "../src/types.js";

const source = "https://shop.example";

describe("building events", () => {
  it("uses {reportId}:{type}:{sequence} as the id and the report id as the subject", () => {
    const r = report();
    const e = reportCreatedEvent(r, { source });
    expect(e.id).toBe(`${r.id}:${REPORT_CREATED}:1`);
    expect(e.id).toBe(eventId(r.id, REPORT_CREATED, 1));
    expect(e).toMatchObject({ specversion: "1.0", subject: r.id, source, type: REPORT_CREATED, datacontenttype: "application/json" });
    expect(e.time).toBe(r.createdAt.toISOString());
  });

  it("leaves the reply email out unless the publisher opts in, but says whether one was left", () => {
    const r = report({ contactEmail: "me@example.com" });
    expect(reportCreatedEvent(r, { source }).data).not.toHaveProperty("contactEmail");
    expect(reportCreatedEvent(r, { source }).data.replyPossible).toBe(true);
    expect(reportCreatedEvent(r, { source, includeContactEmail: true }).data.contactEmail).toBe("me@example.com");
    expect(reportCreatedEvent(report({ contactEmail: null }), { source }).data.replyPossible).toBe(false);
  });

  it("names files by key, never with their bytes or anything else on the record", () => {
    const withExtra = { key: "k/1.png", contentType: "image/png", size: 3, bytes: new Uint8Array([1, 2, 3]) };
    const e = reportCreatedEvent(report({ files: [withExtra] }), { source });
    expect(e.data.files).toEqual([{ key: "k/1.png", contentType: "image/png", size: 3 }]);
    expect(serializeEvent(e)).not.toContain("bytes");
  });

  it("never carries the user agent", () => {
    expect(serializeEvent(reportCreatedEvent(report({ userAgent: "SecretBrowser/1" }), { source }))).not.toContain("SecretBrowser");
  });

  it("refuses to build an event without a source", () => {
    expect(() => reportCreatedEvent(report(), { source: "" })).toThrow(/source/);
  });

  it("serialises in a fixed key order, whatever order the object has", () => {
    const e = reportCreatedEvent(report(), { source });
    const { data: _data, ...rest } = e;
    const shuffled = JSON.parse(JSON.stringify({ data: e.data, ...Object.fromEntries(Object.entries(rest).reverse()) })) as ReportEvent;
    shuffled.data = Object.fromEntries(Object.entries(e.data).reverse()) as ReportEvent["data"];
    expect(serializeEvent(shuffled)).toBe(serializeEvent(e));
  });

  it("builds status changes with their sequence", () => {
    const changedAt = new Date("2026-11-08T09:30:00.000Z");
    const e = reportStatusChangedEvent(
      { reportId: "r1", previousStatus: "new", status: "dismissed", resolution: null, changedAt, sequence: 3 },
      { source },
    );
    expect(e.id).toBe(`r1:${REPORT_STATUS_CHANGED}:3`);
    expect(e.data).toEqual({
      reportId: "r1",
      shortRef: "r1",
      previousStatus: "new",
      status: "dismissed",
      resolution: null,
      changedAt: changedAt.toISOString(),
    });
  });

  it("anonymises a created event, and leaves status changes alone", () => {
    const r = report({ reporterId: "u1", contactEmail: "me@example.com", files: [{ key: "k", contentType: "image/png", size: 1 }] });
    const json = anonymizeEventJson(serializeEvent(reportCreatedEvent(r, { source, includeContactEmail: true })));
    expect(JSON.parse(json).data).toMatchObject({ reporterId: null, contactEmail: null, files: [], message: r.message });
    const plain = anonymizeEventJson(serializeEvent(reportCreatedEvent(r, { source })));
    expect(JSON.parse(plain).data).not.toHaveProperty("contactEmail");
    const status = serializeEvent(
      reportStatusChangedEvent(
        { reportId: r.id, previousStatus: "new", status: "addressed", resolution: "x", changedAt: new Date(), sequence: 1 },
        { source },
      ),
    );
    expect(anonymizeEventJson(status)).toBe(status);
  });
});

describe("withEvents", () => {
  const publishers = [new RecordingPublisher("hook"), new RecordingPublisher("desk", true)];

  it("fails loudly when publishers are configured but the store has no outbox", () => {
    const plain: FeedbackStore = { save: async () => {} };
    expect(isOutboxStore(plain)).toBe(false);
    expect(() => withEvents(plain, { source, publishers })).toThrow(/no outbox/);
  });

  it("returns the store unchanged when there are no publishers", () => {
    const plain: FeedbackStore = { save: async () => {} };
    expect(withEvents(plain, { source, publishers: [] })).toBe(plain);
  });

  it("refuses two publishers with the same name, and a missing source", () => {
    const store = new MemoryFeedbackStore();
    expect(() => withEvents(store, { source, publishers: [new RecordingPublisher("x"), new RecordingPublisher("x")] })).toThrow(
      /both named/,
    );
    expect(() => withEvents(store, { source: "", publishers })).toThrow(/source/);
  });

  it("writes a created event per publisher with the report, the email only for the one that opted in", async () => {
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers });
    const r = report({ contactEmail: "me@example.com" });
    await store.save(r);
    const deliveries = [...raw.outbox.values()];
    expect(deliveries.map((d) => [d.publisher, d.eventId])).toEqual([
      ["hook", `${r.id}:${REPORT_CREATED}:1`],
      ["desk", `${r.id}:${REPORT_CREATED}:1`],
    ]);
    expect(JSON.parse(deliveries[0]!.payload).data).not.toHaveProperty("contactEmail");
    expect(JSON.parse(deliveries[1]!.payload).data.contactEmail).toBe("me@example.com");
    expect(deliveries[0]!.payload).toBe(serializeEvent(reportCreatedEvent(r, { source })));
  });

  it("writes a status_changed event when setStatus changes the status, and none when it does not", async () => {
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers: [publishers[0]!] });
    const r = report();
    await store.save(r);
    expect(await store.setStatus(r.id, "addressed", "fixed")).toBe(true);
    expect(await store.setStatus(r.id, "addressed", "fixed again")).toBe(true);
    expect(await store.setStatus(r.id, "new")).toBe(true);
    const changes = [...raw.outbox.values()].filter((d) => d.type === REPORT_STATUS_CHANGED);
    expect(changes.map((d) => d.eventId)).toEqual([`${r.id}:${REPORT_STATUS_CHANGED}:1`, `${r.id}:${REPORT_STATUS_CHANGED}:2`]);
    expect(JSON.parse(changes[0]!.payload).data).toMatchObject({ previousStatus: "new", status: "addressed", resolution: "fixed" });
    expect((await store.find(r.id))?.resolution).toBeNull();
    expect(await store.setStatus(crypto.randomUUID(), "addressed")).toBe(false);
  });

  it("puts who changed the status and why on the event, only when given", async () => {
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers: [publishers[0]!] });
    const r = report();
    await store.save(r);
    await store.setStatus(r.id, "dismissed", "spam", { actor: "agent:triage-bot", reason: "Looks automated" });
    await store.setStatus(r.id, "new");
    const [withDetails, without] = [...raw.outbox.values()]
      .filter((d) => d.type === REPORT_STATUS_CHANGED)
      .map((d) => JSON.parse(d.payload).data);
    expect(withDetails).toMatchObject({ actor: "agent:triage-bot", reason: "Looks automated" });
    expect(withDetails).not.toHaveProperty("links");
    expect(without).not.toHaveProperty("actor");
    expect(without).not.toHaveProperty("reason");
  });
});
