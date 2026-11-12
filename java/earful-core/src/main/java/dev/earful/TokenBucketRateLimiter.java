package dev.earful;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.LongSupplier;

/**
 * An in-memory token bucket per key: {@code capacity} requests at once, refilled at {@code
 * refillPerSecond}. Remembers at most {@code maxKeys} keys, forgetting the least recently used.
 * Retry-After is {@code max(1, ceil((1 - tokens) / refillPerSecond))}, or 3600 without refill. Time
 * is monotonic ({@link System#nanoTime}), so setting the system clock back or forward neither
 * drains nor refills a bucket.
 */
public final class TokenBucketRateLimiter implements RateLimiter {
    private final double capacity;
    private final double refillPerSecond;
    private final int maxKeys;
    private final LongSupplier nanoTime;
    // LRU-ordered: insertion order preserved, oldest entry at the head.
    private final Map<String, Bucket> buckets = new LinkedHashMap<>();
    // A lock, not synchronized: synchronized pins a virtual thread to its carrier.
    private final java.util.concurrent.locks.ReentrantLock lock =
            new java.util.concurrent.locks.ReentrantLock();

    private static final class Bucket {
        final double tokens;
        final long at;

        Bucket(double tokens, long at) {
            this.tokens = tokens;
            this.at = at;
        }
    }

    /** The default: 10 a minute. */
    public TokenBucketRateLimiter() {
        this(10, 10.0 / 60, 10_000);
    }

    /** A limiter with these settings. */
    public TokenBucketRateLimiter(double capacity, double refillPerSecond, int maxKeys) {
        this(capacity, refillPerSecond, maxKeys, System::nanoTime);
    }

    /**
     * A limiter with these settings and its own time source, for tests.
     *
     * @param nanoTime monotonic nanoseconds, as {@link System#nanoTime}
     */
    public TokenBucketRateLimiter(
            double capacity, double refillPerSecond, int maxKeys, LongSupplier nanoTime) {
        this.capacity = capacity;
        this.refillPerSecond = refillPerSecond;
        this.maxKeys = maxKeys;
        this.nanoTime = nanoTime;
    }

    @Override
    public RateLimitDecision take(String key) {
        lock.lock();
        try {
            long now = nanoTime.getAsLong();
            double tokens = capacity;
            Bucket existing = buckets.get(key);
            if (existing != null) {
                double elapsedSecs = Math.max(0, now - existing.at) / 1e9;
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
