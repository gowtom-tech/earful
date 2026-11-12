/**
 * Relaying events: from the outbox to each publisher, at least once, with backoff, leases and
 * dead-lettering.
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import { SpanKind } from "@opentelemetry/api";
import { requireOutboxStore } from "./outbox.js";
import { eventContext, inSpan } from "./telemetry.js";
import type { ClaimedDelivery, EventPublisher, FeedbackStore, Logger, OutboxStats, OutboxStore } from "./types.js";

/** Settings of `relayOnce`. @experimental */
export interface RelayOptions {
  /** A store with an outbox (the one `withEvents` returned, or the raw store). */
  store: FeedbackStore;
  /** The same list given to `withEvents`. */
  publishers: readonly EventPublisher[];
  /** Deliveries leased per publisher per pass. Default 20. */
  batchSize?: number;
  /** Attempts before a delivery is dead. Default 10 (about a day of backoff). */
  maxAttempts?: number;
  /** How long a lease lasts. Must be longer than `publishTimeoutMs`. Default 120 000. */
  leaseMs?: number;
  /** Per-publish time limit. Default 30 000. */
  publishTimeoutMs?: number;
  /** First retry delay; doubles each attempt, with jitter. Default 180 000 (3 minutes). */
  backoffBaseMs?: number;
  /** Longest retry delay. Default 43 200 000 (12 hours). */
  backoffMaxMs?: number;
  logger?: Logger;
  /** For tests. */
  now?: () => Date;
  /** For tests: 0 <= random() < 1. */
  random?: () => number;
}

/** What one pass did for one publisher. @experimental */
export interface PublisherPass {
  claimed: number;
  delivered: number;
  failed: number;
  dead: number;
  /** Handed back unsent, for the next claim: the relay was stopping, or the lease was too short to send another. */
  released: number;
}

/** What one pass did, by publisher name. @experimental */
export type RelayPass = Record<string, PublisherPass>;

/**
 * The delay before the next attempt: `base * 2^(attempts-1)`, capped at `max`, then scaled by a
 * random factor in [0.5, 1) so that a burst of failures does not retry in lockstep.
 *
 * @experimental
 */
export function backoffDelay(attempts: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempts - 1));
  return Math.round(exponential * (0.5 + random() / 2));
}

interface Resolved {
  store: OutboxStore;
  publishers: readonly EventPublisher[];
  batchSize: number;
  maxAttempts: number;
  leaseMs: number;
  publishTimeoutMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  logger: Logger;
  now: () => Date;
  random: () => number;
}

function resolve(options: RelayOptions): Resolved {
  const store = requireOutboxStore(options.store, options.publishers);
  const r: Resolved = {
    store,
    publishers: options.publishers,
    batchSize: options.batchSize ?? 20,
    maxAttempts: options.maxAttempts ?? 10,
    leaseMs: options.leaseMs ?? 120_000,
    publishTimeoutMs: options.publishTimeoutMs ?? 30_000,
    backoffBaseMs: options.backoffBaseMs ?? 180_000,
    backoffMaxMs: options.backoffMaxMs ?? 43_200_000,
    logger: options.logger ?? console,
    now: options.now ?? (() => new Date()),
    random: options.random ?? Math.random,
  };
  if (r.publishTimeoutMs >= r.leaseMs)
    throw new Error("earful: leaseMs must be longer than publishTimeoutMs, or a slow publish is sent twice.");
  if (r.maxAttempts < 1 || r.batchSize < 1) throw new Error("earful: maxAttempts and batchSize must be at least 1.");
  return r;
}

async function passFor(r: Resolved, publisher: EventPublisher, signal?: AbortSignal): Promise<PublisherPass> {
  const pass: PublisherPass = { claimed: 0, delivered: 0, failed: 0, dead: 0, released: 0 };
  const claimedAt = r.now();
  const claimed = await tryClaim(r, publisher, claimedAt, pass);
  if (!claimed) return pass;
  return deliverLoop(r, publisher, signal, claimed, claimedAt, pass);
}

async function tryClaim(r: Resolved, publisher: EventPublisher, claimedAt: Date, pass: PublisherPass): Promise<ClaimedDelivery[]> {
  try {
    const claimed = await r.store.claimPending(publisher.name, r.batchSize, claimedAt, r.leaseMs);
    pass.claimed = claimed.length;
    return claimed;
  } catch (error) {
    r.logger.warn("earful: could not read the event outbox", { publisher: publisher.name, error: String(error) });
    return [];
  }
}

async function deliverLoop(
  r: Resolved,
  publisher: EventPublisher,
  signal: AbortSignal | undefined,
  claimed: ClaimedDelivery[],
  claimedAt: Date,
  pass: PublisherPass,
): Promise<PublisherPass> {
  const leaseEnds = claimedAt.getTime() + r.leaseMs;
  for (const delivery of claimed) {
    const ref = { publisher: publisher.name, eventId: delivery.eventId, attempts: delivery.attempts };
    await handleOneDelivery(r, publisher, signal, leaseEnds, ref, delivery, pass);
  }
  return pass;
}

async function handleOneDelivery(
  r: Resolved,
  publisher: EventPublisher,
  signal: AbortSignal | undefined,
  leaseEnds: number,
  ref: { publisher: string; eventId: string; attempts: number },
  delivery: ClaimedDelivery,
  pass: PublisherPass,
): Promise<void> {
  // Stopping, or a publish running to its timeout would outlast the lease (and another relay could
  // claim and send the event meanwhile): hand it back now for the next claim, attempt not spent.
  if (signal?.aborted || leaseEnds - r.now().getTime() < r.publishTimeoutMs) {
    if (await r.store.release(delivery.eventId, publisher.name, delivery.lease).catch(() => false)) pass.released += 1;
    return;
  }
  const result = await tryPublish(r, publisher, delivery);
  if (result.ok) {
    await recordDelivery(r, ref, delivery, pass);
  } else {
    await handlePublishError(r, ref, delivery, result.error, pass);
  }
}

interface PublishResult {
  ok: boolean;
  error: Error;
}

/**
 * One PRODUCER span per delivery, a child of the trace the event carries: the delivery sits in the
 * visitor's trace however much later it is sent. A failure marks it and is rethrown to the catch.
 */
function tryPublish(r: Resolved, publisher: EventPublisher, delivery: ClaimedDelivery): Promise<PublishResult> {
  return inSpan(
    "earful.event.deliver",
    () =>
      publisher.publish(
        { id: delivery.eventId, type: delivery.type, reportId: delivery.reportId, json: delivery.payload },
        AbortSignal.timeout(r.publishTimeoutMs),
      ),
    {
      kind: SpanKind.PRODUCER,
      parent: eventContext(delivery.payload),
      attributes: {
        "messaging.system": "earful",
        "messaging.operation.type": "send",
        "messaging.destination.name": publisher.name,
        "messaging.message.id": delivery.eventId,
        "earful.event.type": delivery.type,
        "earful.report.id": delivery.reportId,
      },
    },
  )
    .then(() => ({ ok: true, error: new Error("") }))
    .catch((error: unknown) => ({
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    }));
}

async function recordDelivery(
  r: Resolved,
  ref: { publisher: string; eventId: string; attempts: number },
  delivery: ClaimedDelivery,
  pass: PublisherPass,
): Promise<void> {
  try {
    if (await r.store.markDelivered(delivery.eventId, ref.publisher, delivery.lease, r.now())) {
      pass.delivered += 1;
    } else {
      leaseLost(r, ref);
    }
  } catch (error) {
    // Sent but not recorded: it will be sent again. Consumers deduplicate by id.
    r.logger.warn("earful: delivered an event but could not record it; it will be sent again", { ...ref, error: String(error) });
  }
}

async function handlePublishError(
  r: Resolved,
  ref: { publisher: string; eventId: string; attempts: number },
  delivery: ClaimedDelivery,
  error: Error,
  pass: PublisherPass,
): Promise<void> {
  const message = error.message;
  try {
    if (delivery.attempts >= r.maxAttempts) {
      await handleDead(r, ref, delivery, message, pass);
    } else {
      await handleFailed(r, ref, delivery, message, pass);
    }
  } catch (markError) {
    r.logger.warn("earful: could not record a failed delivery; it is retried when its lease runs out", {
      ...ref,
      error: String(markError),
    });
  }
}

async function handleDead(
  r: Resolved,
  ref: { publisher: string; eventId: string; attempts: number },
  delivery: ClaimedDelivery,
  message: string,
  pass: PublisherPass,
): Promise<void> {
  if (!(await r.store.markDead(delivery.eventId, ref.publisher, delivery.lease, message, r.now()))) {
    leaseLost(r, ref);
    return;
  }
  pass.dead += 1;
  (r.logger.error ?? r.logger.warn).call(r.logger, "earful: gave up on an event; re-drive it once the target is fixed", {
    ...ref,
    error: message,
  });
}

async function handleFailed(
  r: Resolved,
  ref: { publisher: string; eventId: string; attempts: number },
  delivery: ClaimedDelivery,
  message: string,
  pass: PublisherPass,
): Promise<void> {
  const next = new Date(r.now().getTime() + backoffDelay(delivery.attempts, r.backoffBaseMs, r.backoffMaxMs, r.random));
  if (!(await r.store.markFailed(delivery.eventId, ref.publisher, delivery.lease, message, next))) {
    leaseLost(r, ref);
    return;
  }
  pass.failed += 1;
  r.logger.warn("earful: event delivery failed; will retry", { ...ref, error: message, nextAttemptAt: next.toISOString() });
}

/** The lease ran out during the publish and another claim holds the delivery: its outcome is that claim's to record. */
function leaseLost(r: Resolved, ref: Record<string, unknown>) {
  r.logger.warn("earful: an event's lease ran out while it was being published; it may be sent again", ref);
}

async function runPass(r: Resolved, signal?: AbortSignal): Promise<RelayPass> {
  // Each publisher on its own: a slow or failing one never holds up the others.
  const passes = await Promise.all(r.publishers.map((p) => passFor(r, p, signal)));
  return Object.fromEntries(r.publishers.map((p, i) => [p.name, passes[i]!]));
}

async function statsOf(r: Resolved): Promise<Record<string, OutboxStats>> {
  const all = await Promise.all(r.publishers.map((p) => r.store.outboxStats(p.name)));
  return Object.fromEntries(r.publishers.map((p, i) => [p.name, all[i]!]));
}

/**
 * One pass over the outbox: leases due deliveries for each publisher, publishes them and records
 * the outcome. For serverless hosts: run it from a cron job, or after a request. Throws at once when
 * the store has no outbox.
 *
 * @experimental
 */
export function relayOnce(options: RelayOptions): Promise<RelayPass> {
  return runPass(resolve(options));
}

/** Settings of `startEventRelay`. @experimental */
export interface EventRelayOptions extends RelayOptions {
  /** Pause between passes when there was nothing more to do. Default 5 000. */
  intervalMs?: number;
  /** Called after every pass with what is waiting per publisher, e.g. to set metrics. */
  onStats?: (stats: Record<string, OutboxStats>) => void;
}

/** A running relay. @experimental */
export interface EventRelay {
  /** Stops after the publish in progress, and hands back what it had leased but not sent. */
  stop(): Promise<void>;
  /** Runs one pass now, alongside the loop. */
  relayOnce(): Promise<RelayPass>;
  /** Pending count, dead count and oldest pending time per publisher (for metrics and alerts). */
  stats(): Promise<Record<string, OutboxStats>>;
}

/**
 * Relays events in the background until `stop()`. Throws at once when publishers are configured but
 * the store has no outbox. With no publishers it does nothing.
 *
 * @experimental
 */
export function startEventRelay(options: EventRelayOptions): EventRelay {
  if (options.publishers.length === 0) {
    return { stop: async () => {}, relayOnce: async () => ({}), stats: async () => ({}) };
  }
  const r = resolve(options);
  const intervalMs = options.intervalMs ?? 5_000;
  const stopping = new AbortController();

  // One loop per publisher, each on its own schedule: a slow or failing target never holds up the others.
  const loops = r.publishers.map((publisher) => {
    const loop: { timer?: ReturnType<typeof setTimeout>; running: Promise<void> } = { running: Promise.resolve() };
    const tick = async () => {
      let busy = false;
      try {
        const pass = await passFor(r, publisher, stopping.signal);
        // More may be waiting; not when everything claimed was handed back, which would only spin.
        busy = pass.claimed === r.batchSize && pass.released < pass.claimed;
        if (options.onStats) options.onStats(await statsOf(r));
      } catch (error) {
        r.logger.warn("earful: event relay pass failed", { publisher: publisher.name, error: String(error) });
      }
      if (!stopping.signal.aborted) schedule(busy ? 0 : intervalMs);
    };
    const schedule = (ms: number) => {
      loop.timer = setTimeout(() => {
        loop.running = tick();
      }, ms);
      // A relay alone must not keep a process alive.
      loop.timer.unref?.();
    };
    schedule(0);
    return loop;
  });

  return {
    async stop() {
      stopping.abort();
      for (const loop of loops) clearTimeout(loop.timer);
      await Promise.all(loops.map((loop) => loop.running));
    },
    relayOnce: () => runPass(r),
    stats: () => statsOf(r),
  };
}
