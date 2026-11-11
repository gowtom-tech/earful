package dev.earful;

import java.time.Clock;

/**
 * An in-memory token bucket per key: {@code capacity} requests at once, refilled at {@code
 * refillPerSecond}. Remembers at most {@code maxKeys} keys, forgetting the least recently used.
 * Retry-After is {@code max(1, ceil((1 - tokens) / refillPerSecond))}, or 3600 without refill.
 */
public final class TokenBucketRateLimiter implements RateLimiter {
    /** The default: 10 a minute. */
    public TokenBucketRateLimiter() {
        this(10, 10.0 / 60, 10_000, Clock.systemUTC());
    }

    /** A limiter with these settings. */
    public TokenBucketRateLimiter(
            double capacity, double refillPerSecond, int maxKeys, Clock clock) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public RateLimitDecision take(String key) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
