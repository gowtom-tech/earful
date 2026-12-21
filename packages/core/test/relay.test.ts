import { report } from "@earful-dev/test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REPORT_CREATED } from "../src/events.js";
import { withEvents } from "../src/outbox.js";
import { backoffDelay, relayOnce, startEventRelay } from "../src/relay.js";
import { MemoryFeedbackStore, RecordingPublisher, silentLogger } from "../src/testing.js";
import type { EventPublisher, FeedbackStore, OutboxEvent } from "../src/types.js";

const source = "https://shop.example";

function clock(start = Date.parse("2026-11-08T10:00:00.000Z")) {
  let t = start;
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
}

const logs = () => {
  const lines: { level: string; message: string; data?: Record<string, unknown> }[] = [];
  return {
    lines,
    logger: {
      info: (message: string, data?: Record<string, unknown>) => lines.push({ level: "info", message, data }),
      warn: (message: string, data?: Record<string, unknown>) => lines.push({ level: "warn", message, data }),
      error: (message: string, data?: Record<string, unknown>) => lines.push({ level: "error", message, data }),
    },
  };
};

async function setup(publishers: EventPublisher[], reports = 1) {
  const c = clock();
  const raw = new MemoryFeedbackStore();
  const store = withEvents(raw, { source, publishers, now: c.now });
  const saved = [];
  for (let i = 0; i < reports; i++) {
    const r = report();
    await store.save(r);
    saved.push(r);
  }
  return { c, raw, store, saved };
}

describe("backoffDelay", () => {
  it("doubles from the base, caps at the maximum, and jitters between half and all of it", () => {
    expect(backoffDelay(1, 1000, 60_000, () => 0.999999)).toBe(1000);
    expect(backoffDelay(1, 1000, 60_000, () => 0)).toBe(500);
    expect(backoffDelay(4, 1000, 60_000, () => 0.999999)).toBe(8000);
    expect(backoffDelay(30, 1000, 60_000, () => 0.999999)).toBe(60_000);
  });

  it("adds up to about a day over the default ten attempts", () => {
    let total = 0;
    for (let attempt = 1; attempt < 10; attempt++) total += backoffDelay(attempt, 180_000, 43_200_000, () => 0.999999);
    expect(total / 3_600_000).toBeGreaterThan(20);
    expect(total / 3_600_000).toBeLessThan(30);
  });
});

describe("relayOnce", () => {
  it("fails loudly when the store has no outbox", () => {
    const plain: FeedbackStore = { save: async () => {} };
    expect(() => relayOnce({ store: plain, publishers: [new RecordingPublisher()] })).toThrow(/no outbox/);
  });

  it("refuses a lease shorter than the publish timeout", () => {
    expect(() =>
      relayOnce({ store: new MemoryFeedbackStore(), publishers: [new RecordingPublisher()], leaseMs: 1000, publishTimeoutMs: 1000 }),
    ).toThrow(/leaseMs/);
  });

  it("refuses maxAttempts or batchSize below 1", () => {
    expect(() => relayOnce({ store: new MemoryFeedbackStore(), publishers: [new RecordingPublisher()], maxAttempts: 0 })).toThrow(
      /maxAttempts/,
    );
    expect(() => relayOnce({ store: new MemoryFeedbackStore(), publishers: [new RecordingPublisher()], batchSize: 0 })).toThrow(
      /batchSize/,
    );
  });

  it("publishes the stored bytes once and records the delivery", async () => {
    const hook = new RecordingPublisher("hook");
    const { c, raw, store, saved } = await setup([hook]);
    expect(await relayOnce({ store, publishers: [hook], now: c.now })).toEqual({
      hook: { claimed: 1, delivered: 1, failed: 0, dead: 0, released: 0 },
    });
    expect(hook.events.map((e) => e.id)).toEqual([`${saved[0]!.id}:${REPORT_CREATED}:1`]);
    expect(hook.events[0]!.json).toBe([...raw.outbox.values()][0]!.payload);
    expect(hook.events[0]!.reportId).toBe(saved[0]!.id);
    await relayOnce({ store, publishers: [hook], now: c.now });
    expect(hook.events).toHaveLength(1);
  });

  it("counts an event it sent but could not record as neither failed nor dead, and says it will be sent again", async () => {
    // A refactor once folded "record the delivery" into the publish try: a store blip after a good
    // send then spent an attempt, and enough of them dead-lettered an event the consumer already had.
    const hook = new RecordingPublisher("hook");
    const { c, store } = await setup([hook]);
    vi.spyOn(store as unknown as { markDelivered: () => Promise<boolean> }, "markDelivered").mockRejectedValue(new Error("db down"));
    const { lines, logger } = logs();
    expect((await relayOnce({ store, publishers: [hook], now: c.now, logger })).hook).toEqual({
      claimed: 1,
      delivered: 0,
      failed: 0,
      dead: 0,
      released: 0,
    });
    expect(hook.events).toHaveLength(1);
    expect(lines).toEqual([
      expect.objectContaining({ level: "warn", message: expect.stringContaining("could not record it; it will be sent again") }),
    ]);
  });

  it("retries a failure after the backoff, not before", async () => {
    const hook = new RecordingPublisher("hook");
    hook.down = true;
    const { c, store } = await setup([hook]);
    const opts = { store, publishers: [hook], now: c.now, random: () => 0.999999, backoffBaseMs: 10_000, logger: silentLogger };
    expect((await relayOnce(opts)).hook).toMatchObject({ failed: 1 });
    hook.down = false;
    c.advance(9_000);
    expect((await relayOnce(opts)).hook).toMatchObject({ claimed: 0 });
    c.advance(1_000);
    expect((await relayOnce(opts)).hook).toMatchObject({ delivered: 1 });
  });

  it("dead-letters after maxAttempts, logs it once as an error, and delivers after a re-drive", async () => {
    const hook = new RecordingPublisher("hook");
    hook.down = true;
    const { c, raw, store } = await setup([hook]);
    const log = logs();
    const opts = { store, publishers: [hook], now: c.now, maxAttempts: 3, backoffBaseMs: 1_000, logger: log.logger };
    for (let i = 0; i < 5; i++) {
      await relayOnce(opts);
      c.advance(10_000);
    }
    expect(await raw.outboxStats("hook")).toMatchObject({ pending: 0, dead: 1 });
    expect(log.lines.filter((l) => l.level === "error")).toHaveLength(1);
    expect(log.lines.filter((l) => l.level === "warn")).toHaveLength(2);
    expect([...raw.outbox.values()][0]).toMatchObject({ state: "dead", attempts: 3, lastError: "hook is down" });

    hook.down = false;
    expect(await raw.redrive({ publisher: "hook" }, c.now())).toBe(1);
    expect((await relayOnce(opts)).hook).toMatchObject({ delivered: 1 });
  });

  it("keeps publishers apart: one failing neither blocks nor duplicates the other", async () => {
    const good = new RecordingPublisher("good");
    const bad = new RecordingPublisher("bad");
    bad.down = true;
    const { c, store } = await setup([good, bad], 3);
    const opts = { store, publishers: [good, bad], now: c.now, logger: silentLogger };
    expect(await relayOnce(opts)).toEqual({
      good: { claimed: 3, delivered: 3, failed: 0, dead: 0, released: 0 },
      bad: { claimed: 3, delivered: 0, failed: 3, dead: 0, released: 0 },
    });
    c.advance(24 * 3_600_000);
    bad.down = false;
    await relayOnce(opts);
    expect(good.events).toHaveLength(3);
    expect(bad.events).toHaveLength(3);
  });

  it("does not wait for a slow publisher before serving the others", async () => {
    let release = () => {};
    let served = () => {};
    const fastServed = new Promise<void>((r) => (served = r));
    const slow: EventPublisher = { name: "slow", publish: () => new Promise<void>((r) => (release = r)) };
    const fast: EventPublisher = { name: "fast", publish: async () => served() };
    const { c, store } = await setup([slow, fast]);
    const pass = relayOnce({ store, publishers: [slow, fast], now: c.now });
    // The slow publish is released only after the fast one has been served.
    await fastServed;
    release();
    expect(await pass).toEqual({
      slow: { claimed: 1, delivered: 1, failed: 0, dead: 0, released: 0 },
      fast: { claimed: 1, delivered: 1, failed: 0, dead: 0, released: 0 },
    });
  });

  it("hands back what it could not send within its lease, without spending an attempt, rather than send it late", async () => {
    // Each publish takes 40 ms of a 100 ms lease with a 60 ms timeout, so only two fit: a third
    // could still be running when the lease runs out and another relay claims it.
    let advance = (_ms: number) => {};
    const sent: string[] = [];
    const slow: EventPublisher = {
      name: "slow",
      publish: async (e: OutboxEvent) => {
        advance(40);
        sent.push(e.id);
      },
    };
    const { c, raw, store } = await setup([slow], 6);
    advance = c.advance;
    const opts = { store, publishers: [slow], now: c.now, leaseMs: 100, publishTimeoutMs: 60, logger: silentLogger };
    expect((await relayOnce(opts)).slow).toEqual({ claimed: 6, delivered: 2, failed: 0, dead: 0, released: 4 });
    const waiting = [...raw.outbox.values()].filter((d) => d.state === "pending");
    expect(waiting.map((d) => [d.attempts, d.lockedUntil.getTime()])).toEqual(Array(4).fill([0, 0]));
    await relayOnce(opts);
    await relayOnce(opts);
    expect(sent).toHaveLength(6);
    expect(new Set(sent).size).toBe(6);
  });

  it("relays an event type it has never heard of, untouched (the outbox is generic)", async () => {
    const hook = new RecordingPublisher("hook");
    const raw = new MemoryFeedbackStore();
    const r = report();
    const type = "dev.earful.report.decision_recorded.v1";
    const json = JSON.stringify({ id: `${r.id}:${type}:1`, type, data: { decision: "pursue" } });
    await raw.saveWithEvents(r, [
      { eventId: `${r.id}:${type}:1`, publisher: "hook", type, reportId: r.id, payload: json, createdAt: new Date() },
    ]);
    expect((await relayOnce({ store: raw, publishers: [hook] })).hook).toMatchObject({ delivered: 1 });
    expect(hook.events).toEqual([{ id: `${r.id}:${type}:1`, type, reportId: r.id, json }]);
  });

  it("aborts a publish that takes longer than the timeout and retries it", async () => {
    const hanging: EventPublisher = {
      name: "hanging",
      publish: (_e: OutboxEvent, signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    };
    const { c, store } = await setup([hanging]);
    const pass = await relayOnce({ store, publishers: [hanging], now: c.now, publishTimeoutMs: 20, leaseMs: 1_000, logger: silentLogger });
    expect(pass.hanging).toMatchObject({ failed: 1 });
  });
});

describe("startEventRelay", () => {
  it("does nothing, and checks nothing, without publishers", async () => {
    const relay = startEventRelay({ store: { save: async () => {} }, publishers: [] });
    expect(await relay.stats()).toEqual({});
    await relay.stop();
  });

  it("runs each publisher on its own schedule, so a slow one does not hold up the others", async () => {
    let finish = () => {};
    const stuck = new Promise<void>((r) => (finish = r));
    const slow: EventPublisher = { name: "slow", publish: () => stuck };
    const fast = new RecordingPublisher("fast");
    const { c, store } = await setup([slow, fast], 3);
    // One delivery per pass and a long interval: the fast publisher needs three passes in a row.
    const relay = startEventRelay({ store, publishers: [slow, fast], now: c.now, batchSize: 1, intervalMs: 60_000, logger: silentLogger });
    const deadline = Date.now() + 5_000;
    while (fast.events.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(fast.events).toHaveLength(3);
    finish();
    await relay.stop();
  });

  it("hands back what it leased but had not sent when stopped, without spending an attempt or losing the last error", async () => {
    const down = new RecordingPublisher("hook");
    down.down = true;
    const { c, raw, store } = await setup([down], 2);
    await relayOnce({ store, publishers: [down], now: c.now, logger: silentLogger });
    c.advance(24 * 3_600_000);
    let started = () => {};
    let finish = () => {};
    const publishing = new Promise<void>((r) => (started = r));
    const hook: EventPublisher = {
      name: "hook",
      publish: () => {
        started();
        return new Promise<void>((r) => (finish = r));
      },
    };
    const relay = startEventRelay({ store, publishers: [hook], now: c.now, logger: silentLogger });
    await publishing;
    const stopped = relay.stop();
    finish();
    await stopped;
    const [sent, back] = [...raw.outbox.values()].sort((a, b) => a.state.localeCompare(b.state));
    expect(sent).toMatchObject({ state: "delivered" });
    expect(back).toMatchObject({ state: "pending", attempts: 1, lastError: "hook is down", lease: null });
    expect(back!.nextAttemptAt.getTime()).toBeLessThanOrEqual(c.now().getTime());
  });

  // Fake timers: the relay's intervals, backoff and clock all run on test time, so the outcome
  // does not depend on how fast the machine is.
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers every event exactly once per publisher across a restart while the target was down", async () => {
    vi.useFakeTimers();
    const hook = new RecordingPublisher("hook");
    const desk = new RecordingPublisher("desk", true);
    hook.down = true;
    desk.down = true;
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source, publishers: [hook, desk] });
    const opts = { store, publishers: [hook, desk], intervalMs: 5, backoffBaseMs: 5, backoffMaxMs: 20, logger: silentLogger };

    // 1. The publishers are down. 2. Reports arrive (and a status change).
    const first = startEventRelay(opts);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = report();
      await store.save(r);
      ids.push(`${r.id}:${REPORT_CREATED}:1`);
    }
    await store.setStatus(ids[0]!.split(":")[0]!, "addressed", "done");
    await vi.advanceTimersByTimeAsync(50);
    expect(hook.events).toHaveLength(0);

    // 3. The relay stops and a new one starts (a deploy). 4. The publishers come back.
    await first.stop();
    const second = startEventRelay(opts);
    hook.down = false;
    desk.down = false;
    // Backoff is capped at 20 ms and the interval is 5 ms: a second of test time makes every
    // delivery due many times over, so a duplicate would show up here.
    await vi.advanceTimersByTimeAsync(1_000);
    await second.stop();

    // 5. Every event, exactly once per publisher, by id.
    for (const p of [hook, desk]) {
      const counts = new Map<string, number>();
      for (const e of p.events) counts.set(e.id, (counts.get(e.id) ?? 0) + 1);
      expect(counts.size, p.name).toBe(6);
      expect(
        [...counts.values()].every((n) => n === 1),
        p.name,
      ).toBe(true);
      for (const id of ids) expect(counts.get(id), `${p.name} ${id}`).toBe(1);
    }
    expect(await second.stats()).toEqual({
      hook: { pending: 0, dead: 0, oldestPendingAt: null },
      desk: { pending: 0, dead: 0, oldestPendingAt: null },
    });
  });

  it("reports what is waiting after each pass", async () => {
    vi.useFakeTimers();
    const hook = new RecordingPublisher("hook");
    hook.down = true;
    const { store } = await setup([hook], 2);
    const seen: unknown[] = [];
    const relay = startEventRelay({ store, publishers: [hook], intervalMs: 5, logger: silentLogger, onStats: (s) => seen.push(s) });
    await vi.advanceTimersByTimeAsync(0);
    await relay.stop();
    expect(seen[0]).toMatchObject({ hook: { pending: 2, dead: 0 } });
    expect((seen[0] as { hook: { oldestPendingAt: Date } }).hook.oldestPendingAt).toBeInstanceOf(Date);
  });
});
