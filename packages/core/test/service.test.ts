import { describe, expect, it, vi } from "vitest";
import { inlineDispatcher, NotificationQueue } from "../src/dispatch.js";
import { createFeedbackService, type FeedbackServiceOptions } from "../src/service.js";
import {
  FailingFileStore,
  FailingNotifier,
  MemoryFeedbackStore,
  MemoryFileStore,
  RecordingNotifier,
  sampleFile,
  silentLogger,
} from "../src/testing.js";
import type { FeedbackReport, FeedbackStore } from "../src/types.js";

const ID = "3f2b8c1d-0000-4000-8000-000000000001";

function setup(overrides: Partial<FeedbackServiceOptions> = {}) {
  const store = new MemoryFeedbackStore();
  const files = new MemoryFileStore();
  const notifier = new RecordingNotifier();
  const service = createFeedbackService({
    store,
    files,
    notifiers: [notifier],
    appName: "Acme",
    dispatcher: inlineDispatcher,
    logger: silentLogger,
    newId: () => ID,
    now: () => new Date("2026-11-07T10:00:00Z"),
    ...overrides,
  });
  return { store, files, notifier, service };
}

describe("FeedbackService", () => {
  it("stores the report with server-chosen fields and pings without the email", async () => {
    const { store, notifier, service } = setup();
    const result = await service.submit(
      { category: "bug", message: "Checkout fails", contactEmail: "me@example.com", page: "/checkout?step=2" },
      { reporterId: "user-1", reporterLabel: "kevin" },
    );
    expect(result).toEqual({ ok: true, id: ID });
    expect(store.reports.get(ID)).toEqual<FeedbackReport>({
      id: ID,
      category: "bug",
      message: "Checkout fails",
      contactEmail: "me@example.com",
      page: "/checkout",
      reporterId: "user-1",
      userAgent: null,
      files: [],
      status: "new",
      createdAt: new Date("2026-11-07T10:00:00Z"),
      resolvedAt: null,
      resolution: null,
    });
    expect(notifier.notifications).toHaveLength(1);
    const ping = notifier.notifications[0];
    expect(ping).toMatchObject({
      reportId: ID,
      shortRef: "3f2b8c1d",
      title: "Acme feedback: bug",
      message: "Checkout fails",
      page: "/checkout",
      replyPossible: true,
      reporterLabel: "kevin",
      filesNote: null,
    });
    expect(JSON.stringify(ping)).not.toContain("me@example.com");
  });

  it("does nothing at all when validation fails", async () => {
    const { store, notifier, service } = setup();
    const result = await service.submit({ message: "" });
    expect(result.ok).toBe(false);
    expect(store.reports.size).toBe(0);
    expect(notifier.notifications).toHaveLength(0);
  });

  it("stores files under the report id with our names, and sends them along", async () => {
    const { store, files, notifier, service } = setup();
    await service.submit({ message: "see pics", files: [sampleFile("png"), sampleFile("webm")] });
    expect(store.reports.get(ID)?.files).toEqual([
      { key: `${ID}/1.png`, contentType: "image/png", size: 64 },
      { key: `${ID}/2.webm`, contentType: "video/webm", size: 64 },
    ]);
    expect([...files.files.keys()]).toEqual([`${ID}/1.png`, `${ID}/2.webm`]);
    const ping = notifier.notifications[0];
    expect(ping?.files.map((f) => [f.name, f.contentType, f.isImage])).toEqual([
      ["1.png", "image/png", true],
      ["2.webm", "video/webm", false],
    ]);
    expect(ping?.filesNote).toBe("1 picture, 1 video");
  });

  it("keeps the report when the file store fails, and says so in the ping", async () => {
    const { store, notifier, service } = setup({ files: new FailingFileStore() });
    const result = await service.submit({ message: "x", files: [sampleFile("png"), sampleFile("gif")] });
    expect(result.ok).toBe(true);
    expect(store.reports.get(ID)?.files).toEqual([]);
    expect(notifier.notifications[0]?.files).toHaveLength(2);
    expect(notifier.notifications[0]?.filesNote).toBe("2 could not be stored; shown here only");
  });

  it("treats a missing file store like a failing one", async () => {
    const { notifier, service } = setup({ files: undefined });
    await service.submit({ message: "x", files: [sampleFile("png")] });
    expect(notifier.notifications[0]?.filesNote).toBe("1 could not be stored; shown here only");
  });

  it("notifies nobody when the report cannot be stored", async () => {
    const broken: FeedbackStore = { save: () => Promise.reject(new Error("db down")) };
    const { notifier, service } = setup({ store: broken });
    await expect(service.submit({ message: "x" })).rejects.toThrow("db down");
    expect(notifier.notifications).toHaveLength(0);
  });

  it("stores before it notifies", async () => {
    const order: string[] = [];
    const store: FeedbackStore = { save: async () => void order.push("store") };
    const notifier = { name: "spy", notify: async () => void order.push("notify") };
    const { service } = setup({ store, notifiers: [notifier] });
    await service.submit({ message: "x" });
    expect(order).toEqual(["store", "notify"]);
  });

  it("isolates notifiers: one failing does not stop the next", async () => {
    const recording = new RecordingNotifier();
    const { service } = setup({ notifiers: [new FailingNotifier(), recording] });
    expect((await service.submit({ message: "x" })).ok).toBe(true);
    expect(recording.notifications).toHaveLength(1);
  });

  it("answers before a slow notifier finishes when queued", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const notify = vi.fn(() => gate);
    const queue = new NotificationQueue({ logger: silentLogger });
    const { service } = setup({ notifiers: [{ name: "slow", notify }], dispatcher: queue });
    const result = await service.submit({ message: "x" });
    expect(result.ok).toBe(true);
    release();
    await service.drain();
    expect(notify).toHaveBeenCalledOnce();
  });

  it("stores the user agent only when given, capped", async () => {
    const { store, service } = setup();
    await service.submit({ message: "x" }, { userAgent: "u".repeat(400) });
    expect(store.reports.get(ID)?.userAgent).toHaveLength(300);
  });
});
