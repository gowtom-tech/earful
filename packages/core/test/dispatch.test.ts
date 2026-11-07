import { describe, expect, it } from "vitest";
import { NotificationQueue } from "../src/dispatch.js";
import { silentLogger } from "../src/testing.js";
import type { FeedbackNotification } from "../src/types.js";

const notification = (id: string, fileBytes = 0): FeedbackNotification => ({
  reportId: id,
  shortRef: id.slice(0, 8),
  title: "Feedback: bug",
  category: "bug",
  message: "m",
  page: null,
  replyPossible: false,
  reporterLabel: null,
  createdAt: new Date(),
  files: fileBytes ? [{ name: "1.png", contentType: "image/png", bytes: new Uint8Array(fileBytes), isImage: true }] : [],
  filesNote: fileBytes ? "1 picture" : null,
});

describe("NotificationQueue", () => {
  it("delivers in order, off the caller", async () => {
    const queue = new NotificationQueue({ logger: silentLogger });
    const seen: string[] = [];
    const deliver = async (n: FeedbackNotification) => void seen.push(n.reportId);
    queue.dispatch(notification("a"), deliver);
    queue.dispatch(notification("b"), deliver);
    expect(seen).toEqual([]);
    await queue.drain();
    expect(seen).toEqual(["a", "b"]);
  });

  it("drops new notifications when full", async () => {
    const queue = new NotificationQueue({ capacity: 1, logger: silentLogger });
    const seen: string[] = [];
    const deliver = async (n: FeedbackNotification) => void seen.push(n.reportId);
    queue.dispatch(notification("a"), deliver);
    queue.dispatch(notification("b"), deliver);
    await queue.drain();
    expect(seen).toEqual(["a"]);
  });

  it("sends the text alone when files would pass the memory budget, and releases the budget", async () => {
    const queue = new NotificationQueue({ fileBudgetBytes: 100, logger: silentLogger });
    const seen: FeedbackNotification[] = [];
    const deliver = async (n: FeedbackNotification) => void seen.push(n);
    queue.dispatch(notification("a", 80), deliver);
    queue.dispatch(notification("b", 80), deliver);
    expect(queue.queuedFileBytes).toBe(80);
    await queue.drain();
    expect(queue.queuedFileBytes).toBe(0);
    expect(seen.map((n) => n.files.length)).toEqual([1, 0]);
    expect(seen[1]?.filesNote).toBe("1 picture");
    queue.dispatch(notification("c", 80), deliver);
    await queue.drain();
    expect(seen[2]?.files).toHaveLength(1);
  });

  it("keeps going after a failed delivery", async () => {
    const queue = new NotificationQueue({ logger: silentLogger });
    const seen: string[] = [];
    queue.dispatch(notification("a"), async () => {
      throw new Error("boom");
    });
    queue.dispatch(notification("b"), async (n) => void seen.push(n.reportId));
    await queue.drain();
    expect(seen).toEqual(["b"]);
  });
});
