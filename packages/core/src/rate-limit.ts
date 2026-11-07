import type { RateLimiter } from "./types.js";

export interface TokenBucketOptions {
  /** Requests allowed in a burst. */
  capacity: number;
  /** Tokens added back per second. 0 means never. */
  refillPerSecond: number;
  /** Keys remembered at most; the least recently used are forgotten first. Default 10 000. */
  maxKeys?: number;
  now?: () => number;
}

/**
 * An in-memory token bucket per key. Per process: behind several replicas each has its own budget,
 * which is usually fine for a flood guard; use a shared limiter (e.g. Redis) if it is not.
 */
export class TokenBucketRateLimiter implements RateLimiter {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  readonly #options: Required<TokenBucketOptions>;

  constructor(options: TokenBucketOptions) {
    this.#options = { maxKeys: 10_000, now: () => Date.now(), ...options };
  }

  async take(key: string): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
    const { capacity, refillPerSecond, maxKeys, now } = this.#options;
    const at = now();
    const previous = this.#buckets.get(key);
    let tokens = capacity;
    if (previous) {
      tokens = Math.min(capacity, previous.tokens + ((at - previous.at) / 1000) * refillPerSecond);
      this.#buckets.delete(key); // re-inserted below, so the Map's order is least recently used first
    }
    const allowed = tokens >= 1;
    if (allowed) tokens -= 1;
    this.#buckets.set(key, { tokens, at });
    while (this.#buckets.size > maxKeys) {
      const oldest = this.#buckets.keys().next().value as string;
      this.#buckets.delete(oldest);
    }
    if (allowed) return { allowed: true };
    const retryAfterSeconds = refillPerSecond > 0 ? Math.max(1, Math.ceil((1 - tokens) / refillPerSecond)) : 3600;
    return { allowed: false, retryAfterSeconds };
  }

  /** Forgets every key (tests). */
  reset(): void {
    this.#buckets.clear();
  }
}
