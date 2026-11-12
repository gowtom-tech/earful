package dev.earful;

import java.time.Clock;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * An in-memory token bucket per key: {@code capacity} requests at once, refilled at {@code
 * refillPerSecond}. Remembers at most {@code maxKeys} keys, forgetting the least recently used.
 * Retry-After is {@code max(1, ceil((1 - tokens) / refillPerSecond))}, or 3600 without refill.
 */
public final class TokenBucketRateLimiter implements RateLimiter {
    private final double capacity;
    private final double refillPerSecond;
    private final int maxKeys;
    private final Clock clock;
    // LRU-ordered: insertion order preserved, oldest entry at the head.
    private final Map<String, Bucket> buckets = new LinkedHashMap<>();
    // A lock, not synchronized: synchronized pins a virtual thread to its carrier.
    private final java.util.concurrent.locks.ReentrantLock lock =
            new java.util.concurrent.locks.ReentrantLock();

    private static final class Bucket {
        final double tokens;
        final Instant at;

        Bucket(double tokens, Instant at) {
            this.tokens = tokens;
            this.at = at;
        }
    }

    /** The default: 10 a minute. */
    public TokenBucketRateLimiter() {
        this(10, 10.0 / 60, 10_000, Clock.systemUTC());
    }

    /** A limiter with these settings. */
    public TokenBucketRateLimiter(
            double capacity, double refillPerSecond, int maxKeys, Clock clock) {
        this.capacity = capacity;
        this.refillPerSecond = refillPerSecond;
        this.maxKeys = maxKeys;
        this.clock = clock;
    }

    @Override
    public RateLimitDecision take(String key) {
        lock.lock();
        try {
            Instant now = clock.instant();
            double tokens = capacity;
            Bucket existing = buckets.get(key);
            if (existing != null) {
                double elapsedSecs = java.time.Duration.between(existing.at, now).toNanos() / 1e9;
                tokens = Math.min(capacity, existing.tokens + elapsedSecs * refillPerSecond);
            }

            boolean allowed = tokens >= 1.0;
            if (allowed) {
                tokens -= 1.0;
            }
            // Move to end (most recently used)
            buckets.remove(key);
            buckets.put(key, new Bucket(tokens, now));

            // Evict least recently used if over maxKeys
            while (buckets.size() > maxKeys) {
                String oldestKey = buckets.keySet().iterator().next();
                buckets.remove(oldestKey);
            }

            if (allowed) {
                return RateLimitDecision.ALLOW;
            }
            int retryAfter;
            if (refillPerSecond > 0) {
                retryAfter = (int) Math.max(1, Math.ceil((1.0 - tokens) / refillPerSecond));
            } else {
                retryAfter = 3600;
            }
            return new RateLimitDecision(false, retryAfter);
        } finally {
            lock.unlock();
        }
    }
}
