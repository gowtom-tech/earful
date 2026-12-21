import { describe, expect, it } from "vitest";
import { TokenBucketRateLimiter } from "../src/rate-limit.js";

describe("TokenBucketRateLimiter", () => {
  it("allows a burst, then refills over time", async () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 0.5, now: () => now });
    expect(await limiter.take("a")).toEqual({ allowed: true });
    expect(await limiter.take("a")).toEqual({ allowed: true });
    expect(await limiter.take("a")).toEqual({ allowed: false, retryAfterSeconds: 2 });
    expect(await limiter.take("b")).toEqual({ allowed: true });
    now = 2000;
    expect(await limiter.take("a")).toEqual({ allowed: true });
  });

  it("forgets the least recently used keys past maxKeys", async () => {
    const limiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 0, maxKeys: 2 });
    await limiter.take("a");
    await limiter.take("b");
    await limiter.take("c");
    expect(await limiter.take("a")).toEqual({ allowed: true });
    expect(await limiter.take("c")).toEqual({ allowed: false, retryAfterSeconds: 3600 });
  });
});
