/**
 * Shared behaviour tests for outbox stores (the events capability), so every store leases, retries
 * and dead-letters the same way. @experimental
 */
import type { FeedbackReport, OutboxEntry, OutboxStore } from "@earful-dev/core";
import { describe, expect, it } from "vitest";
import { report } from "./conformance.js";

const T0 = new Date("2026-11-08T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

export function entry(r: FeedbackReport, publisher: string, over: Partial<OutboxEntry> = {}): OutboxEntry {
  return {
    eventId: `${r.id}:dev.earful.report.created.v1:1`,
    publisher,
    type: "dev.earful.report.created.v1",
    reportId: r.id,
    payload: JSON.stringify({ id: `${r.id}:dev.earful.report.created.v1:1`, publisher }),
    createdAt: T0,
    ...over,
  };
}

/** A real created event, so anonymisation has something to scrub. */
export function createdPayload(r: FeedbackReport): string {
  return JSON.stringify({
    specversion: "1.0",
    id: `${r.id}:dev.earful.report.created.v1:1`,
    source: "https://shop.example",
    type: "dev.earful.report.created.v1",
    subject: r.id,
    time: r.createdAt.toISOString(),
    datacontenttype: "application/json",
    dataschema: "https://example/schema",
    data: {
      reportId: r.id,
      shortRef: r.id.slice(0, 8),
      category: r.category,
      message: r.message,
      page: r.page,
      reporterId: r.reporterId,
      replyPossible: true,
      createdAt: r.createdAt.toISOString(),
      files: r.files,
      contactEmail: r.contactEmail,
    },
  });
}

export function outboxStoreConformance(name: string, make: () => Promise<OutboxStore>) {
  describe(`${name}: OutboxStore conformance`, () => {
    it("saves the report and one delivery per publisher in one write", async () => {
      const store = await make();
      const r = report();
      await store.saveWithEvents(r, [entry(r, "a"), entry(r, "b")]);
      expect(await store.find(r.id)).toEqual(r);
      const a = await store.claimPending("a", 10, at(0), 60_000);
      expect(a).toEqual([{ ...entry(r, "a"), attempts: 1, lease: expect.any(String) }]);
      expect((await store.claimPending("b", 10, at(0), 60_000)).map((d) => d.publisher)).toEqual(["b"]);
      expect(await store.claimPending("c", 10, at(0), 60_000)).toEqual([]);
    });

    it("writes neither the report nor its deliveries when the report is refused", async () => {
      const store = await make();
      const r = report();
      await store.save(r);
      await expect(store.saveWithEvents({ ...r, message: "again" }, [entry(r, "dup")])).rejects.toThrow();
      expect(await store.claimPending("dup", 10, at(0), 60_000)).toEqual([]);
      expect((await store.find(r.id))?.message).toBe(r.message);
    });

    it("does not hand out a leased delivery again until the lease runs out", async () => {
      const store = await make();
      const r = report();
      await store.saveWithEvents(r, [entry(r, "lease")]);
      expect(await store.claimPending("lease", 10, at(0), 60_000)).toHaveLength(1);
      expect(await store.claimPending("lease", 10, at(59_000), 60_000)).toEqual([]);
      const again = await store.claimPending("lease", 10, at(60_000), 60_000);
      expect(again.map((d) => d.attempts)).toEqual([2]);
    });

    it("records an outcome only under the lease that claimed the delivery", async () => {
      const store = await make();
      const r = report();
      await store.saveWithEvents(r, [entry(r, "owner")]);
      const [old] = await store.claimPending("owner", 10, at(0), 1_000);
      // The first lease runs out and another relay claims the delivery.
      const [mine] = await store.claimPending("owner", 10, at(2_000), 60_000);
      expect(mine?.lease).not.toBe(old?.lease);
      expect(await store.markDelivered(old!.eventId, "owner", old!.lease, at(2_001))).toBe(false);
      expect(await store.markFailed(old!.eventId, "owner", old!.lease, "late", at(2_001))).toBe(false);
      expect(await store.markDead(old!.eventId, "owner", old!.lease, "late", at(2_001))).toBe(false);
      expect(await store.release(old!.eventId, "owner", old!.lease)).toBe(false);
      // Still leased to the second claim, which records the outcome.
      expect(await store.claimPending("owner", 10, at(3_000), 60_000)).toEqual([]);
      expect(await store.markDelivered(mine!.eventId, "owner", mine!.lease, at(3_000))).toBe(true);
      expect(await store.outboxStats("owner")).toMatchObject({ pending: 0, dead: 0 });
    });

    it("hands a leased delivery back unsent, due at once, without counting the attempt", async () => {
      const store = await make();
      const r = report();
      await store.saveWithEvents(r, [entry(r, "back")]);
      const [first] = await store.claimPending("back", 10, at(0), 60_000);
      expect(await store.markFailed(first!.eventId, "back", first!.lease, "HTTP 500", at(10_000))).toBe(true);
      const [second] = await store.claimPending("back", 10, at(10_000), 60_000);
      expect(second?.attempts).toBe(2);
      expect(await store.release(second!.eventId, "back", second!.lease)).toBe(true);
      expect(await store.release(second!.eventId, "back", second!.lease)).toBe(false);
      const [third] = await store.claimPending("back", 10, at(10_001), 60_000);
      expect(third?.attempts).toBe(2);
    });

    it("hands each delivery to only one of two concurrent claims", async () => {
      const store = await make();
      const reports = Array.from({ length: 6 }, () => report());
      for (const r of reports) await store.saveWithEvents(r, [entry(r, "race")]);
      const [x, y] = await Promise.all([store.claimPending("race", 6, at(0), 60_000), store.claimPending("race", 6, at(0), 60_000)]);
      const ids = [...x, ...y].map((d) => d.eventId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(6);
    });

    it("respects the limit, oldest first", async () => {
      const store = await make();
      const older = report();
      const newer = report();
      await store.saveWithEvents(newer, [entry(newer, "limit", { createdAt: at(5) })]);
      await store.saveWithEvents(older, [entry(older, "limit", { createdAt: at(1) })]);
      expect((await store.claimPending("limit", 1, at(10), 60_000)).map((d) => d.reportId)).toEqual([older.id]);
    });

    it("does not hand out a delivered event again", async () => {
      const store = await make();
      const r = report();
      await store.saveWithEvents(r, [entry(r, "done")]);
      const [d] = await store.claimPending("done", 10, at(0), 1_000);
      expect(await store.markDelivered(d!.eventId, "done", d!.lease, at(10))).toBe(true);
      expect(await store.claimPending("done", 10, at(5_000), 1_000)).toEqual([]);
      expect(await store.outboxStats("done")).toEqual({ pending: 0, dead: 0, oldestPendingAt: null });
    });

    it("purges only deliveries delivered before the cutoff, and returns how many", async () => {
      const store = await make();
      const publisher = `purge-${crypto.randomUUID()}`;
      const early = report();
      const late = report();
      const waiting = report();
      const dead = report();
      for (const r of [early, late, waiting, dead]) await store.saveWithEvents(r, [entry(r, publisher)]);
      const claimed = await store.claimPending(publisher, 10, at(0), 60_000);
      const lease = (r: FeedbackReport) => claimed.find((d) => d.reportId === r.id)!.lease;
      await store.markDelivered(entry(early, publisher).eventId, publisher, lease(early), at(1_000));
      await store.markDelivered(entry(late, publisher).eventId, publisher, lease(late), at(3_000));
      await store.markDead(entry(dead, publisher).eventId, publisher, lease(dead), "gave up", at(1_000));
      await store.release(entry(waiting, publisher).eventId, publisher, lease(waiting));

      // Optional on the interface for stores written before it; every Earful store must have it.
      expect(store.purgeDelivered).toBeTypeOf("function");
      const purge = (before: Date) => store.purgeDelivered!(before);
      expect(await purge(at(3_000))).toBe(1); // delivered exactly at the cutoff stays
      expect(await purge(at(3_000))).toBe(0);
      expect(await store.outboxStats(publisher)).toEqual({ pending: 1, dead: 1, oldestPendingAt: T0 });
      expect(await store.redrive({ publisher }, at(5_000))).toBe(1); // the dead one is still there
      expect(await purge(at(3_001))).toBe(1);
      expect((await store.claimPending(publisher, 10, at(5_000), 60_000)).map((d) => d.reportId).sort()).toEqual(
        [waiting.id, dead.id].sort(),
      );
      expect(await store.find(early.id)).toEqual(early); // purging events never removes reports
    });

    it("releases a failed delivery and retries it when it is due", async () => {
      const store = await make();
      const r = report();
      await store.saveWithEvents(r, [entry(r, "retry")]);
      const [d] = await store.claimPending("retry", 10, at(0), 60_000);
      expect(await store.markFailed(d!.eventId, "retry", d!.lease, "HTTP 500", at(30_000))).toBe(true);
      expect(await store.claimPending("retry", 10, at(29_000), 60_000)).toEqual([]);
      expect((await store.claimPending("retry", 10, at(30_000), 60_000)).map((x) => x.attempts)).toEqual([2]);
    });

    it("keeps dead deliveries out of claims until re-driven, then retries them afresh", async () => {
      const store = await make();
      const r = report();
      const s = report();
      await store.saveWithEvents(r, [entry(r, "dead")]);
      await store.saveWithEvents(s, [entry(s, "dead")]);
      for (const d of await store.claimPending("dead", 10, at(0), 60_000))
        await store.markDead(d.eventId, "dead", d.lease, "gave up", at(1));
      expect(await store.claimPending("dead", 10, at(120_000), 60_000)).toEqual([]);
      expect(await store.outboxStats("dead")).toEqual({ pending: 0, dead: 2, oldestPendingAt: null });

      expect(await store.redrive({ publisher: "dead", eventId: entry(r, "dead").eventId }, at(200_000))).toBe(1);
      expect(await store.outboxStats("dead")).toMatchObject({ pending: 1, dead: 1 });
      expect(await store.redrive({ publisher: "elsewhere" }, at(200_000))).toBe(0);
      expect(await store.redrive({ publisher: "dead" }, at(200_000))).toBe(1);
      const back = await store.claimPending("dead", 10, at(200_000), 60_000);
      expect(back.map((d) => d.attempts)).toEqual([1, 1]);
    });

    it("counts pending deliveries and the oldest one per publisher", async () => {
      const store = await make();
      const a = report();
      const b = report();
      await store.saveWithEvents(a, [entry(a, "stats", { createdAt: at(1_000) }), entry(a, "other")]);
      await store.saveWithEvents(b, [entry(b, "stats", { createdAt: at(2_000) })]);
      await store.claimPending("stats", 1, at(5_000), 60_000); // leased is still pending
      expect(await store.outboxStats("stats")).toEqual({ pending: 2, dead: 0, oldestPendingAt: at(1_000) });
    });

    it("sets the status with its deliveries, numbering each report's changes from 1", async () => {
      const store = await make();
      const r = report();
      await store.save(r);
      const seen: unknown[] = [];
      const write = (publisher: string) => (change: { sequence: number; previousStatus: string; status: string; reportId: string }) => {
        seen.push({ sequence: change.sequence, previousStatus: change.previousStatus, status: change.status, reportId: change.reportId });
        return [
          entry(r, publisher, {
            eventId: `${r.id}:dev.earful.report.status_changed.v1:${change.sequence}`,
            type: "dev.earful.report.status_changed.v1",
          }),
        ];
      };
      expect(await store.setStatusWithEvents(r.id, "addressed", "fixed", write("status"))).toBe(true);
      expect(await store.setStatusWithEvents(r.id, "addressed", "fixed", () => [])).toBe(true);
      expect(await store.setStatusWithEvents(r.id, "new", null, write("status"))).toBe(true);
      expect(seen).toEqual([
        { sequence: 1, previousStatus: "new", status: "addressed", reportId: r.id },
        { sequence: 2, previousStatus: "addressed", status: "new", reportId: r.id },
      ]);
      expect((await store.claimPending("status", 10, at(0), 60_000)).map((d) => d.eventId.split(":").pop())).toEqual(["1", "2"]);
      expect(await store.find(r.id)).toMatchObject({ status: "new", resolution: null, resolvedAt: null });
      expect(await store.setStatusWithEvents(crypto.randomUUID(), "dismissed", null, write("status"))).toBe(false);
    });

    it("gives the change a time and stores it as the resolution time", async () => {
      const store = await make();
      const r = report();
      await store.save(r);
      let changedAt: Date | undefined;
      await store.setStatusWithEvents(r.id, "dismissed", "spam", (change) => {
        changedAt = change.changedAt;
        return [];
      });
      expect(changedAt).toBeInstanceOf(Date);
      expect((await store.find(r.id))?.resolvedAt?.getTime()).toBe(changedAt?.getTime());
    });

    it("leaves an in_progress report unresolved", async () => {
      const store = await make();
      const r = report();
      await store.save(r);
      await store.setStatusWithEvents(r.id, "declined", "not worth doing", () => []);
      expect((await store.find(r.id))?.resolvedAt).toBeInstanceOf(Date);
      await store.setStatusWithEvents(r.id, "in_progress", null, () => []);
      expect(await store.find(r.id)).toMatchObject({ status: "in_progress", resolvedAt: null });
    });

    it("removes what identifies the reporter from their waiting events too", async () => {
      const store = await make();
      const reporterId = `user-${crypto.randomUUID()}`;
      const mine = report({ reporterId, files: [{ key: "k/1.png", contentType: "image/png", size: 1 }] });
      const other = report({ reporterId: "someone-else" });
      await store.saveWithEvents(mine, [entry(mine, "anon", { payload: createdPayload(mine) })]);
      await store.saveWithEvents(other, [entry(other, "anon", { payload: createdPayload(other) })]);
      await store.anonymizeReporter(reporterId);
      const claimed = await store.claimPending("anon", 10, at(0), 60_000);
      const byReport = Object.fromEntries(claimed.map((d) => [d.reportId, JSON.parse(d.payload).data]));
      expect(byReport[mine.id]).toMatchObject({ reporterId: null, contactEmail: null, files: [], message: mine.message });
      expect(byReport[other.id]).toMatchObject({ reporterId: "someone-else", contactEmail: "person@example.com" });
    });
  });
}
