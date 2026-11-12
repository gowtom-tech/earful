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

/**
 * A rate-limit bucket key for a client IP address, for hosts that key `rateLimiter` by client:
 * one bucket per IPv4 address and one per IPv6 /64 (a single subscriber usually holds a whole /64,
 * so rotating addresses inside it would otherwise reset the limit).
 *
 * - Dotted IPv4 → canonical dotted form.
 * - IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:XXXX:XXXX) → IPv4 dotted form.
 * - Plain IPv6 → first four 16-bit groups in lowercase hex, joined by ":", suffixed with "::/64".
 * - Anything else (null, empty, malformed, a list) → "unknown".
 *
 * Inputs are trimmed, surrounding brackets are stripped, and a zone ID suffix (%eth0) is dropped.
 */
export function rateLimitKeyForIp(ip: string | null | undefined): string {
  if (ip == null) {
    return "unknown";
  }

  let s = ip.trim();

  // Strip one pair of surrounding brackets.
  if (s.startsWith("[") && s.endsWith("]")) {
    s = s.slice(1, -1);
  }

  // Strip a zone-id suffix (%eth0 …).
  const zoneIdx = s.indexOf("%");
  if (zoneIdx !== -1) {
    s = s.slice(0, zoneIdx);
  }

  if (s.length === 0) {
    return "unknown";
  }

  // --- IPv4-mapped IPv6: ::ffff:a.b.c.d ---
  const mappedMatch = s.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
  if (mappedMatch) {
    const parts = mappedMatch.slice(1).map(Number);
    if (parts.every((p) => p >= 0 && p <= 255)) {
      return parts.join(".");
    }
  }

  // --- Hex-encoded IPv4-mapped: ::ffff:XXXX:XXXX ---
  const hexMappedMatch = s.match(/^::ffff:([0-9a-fA-F]{1,4}):([0-9a-fA-F]{1,4})$/i);
  if (hexMappedMatch?.[1] && hexMappedMatch[2]) {
    const hi = Number.parseInt(hexMappedMatch[1], 16);
    const lo = Number.parseInt(hexMappedMatch[2], 16);
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }

  // --- Dotted IPv4: four decimal octets ---
  const ipv4Match = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const parts = ipv4Match.slice(1).map(Number);
    if (parts.every((p) => p >= 0 && p <= 255)) {
      return parts.join(".");
    }
  }

  // --- Pure IPv6 ---
  const ipv6Parts = parseIpv6(s);
  if (ipv6Parts) {
    // First four 16-bit groups in lowercase hex without leading zeros.
    const groups = ipv6Parts.slice(0, 4).map((g) => g.toString(16));
    return `${groups.join(":")}::/64`;
  }

  return "unknown";
}

const HEX_GROUP = /^[0-9a-f]{1,4}$/i;

/** The 8 groups of an IPv6 address, full or with one "::"; null when it is not one. No node:net: runs on every runtime. */
function parseIpv6(s: string): number[] | null {
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const side = (h: string) => (h === "" ? [] : h.split(":"));
  const left = side(halves[0] as string);
  const right = halves.length === 2 ? side(halves[1] as string) : [];
  if (halves.length === 2 && left.length + right.length > 7) return null;
  const groups = halves.length === 2 ? [...left, ...new Array<string>(8 - left.length - right.length).fill("0"), ...right] : left;
  if (groups.length !== 8 || !groups.every((g) => HEX_GROUP.test(g))) return null;
  return groups.map((g) => Number.parseInt(g, 16));
}
