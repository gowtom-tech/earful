package dev.earful;

/** Limits how often a client may submit. */
@FunctionalInterface
public interface RateLimiter {
    /** Takes one request from the key's allowance. */
    RateLimitDecision take(String key);

    /**
     * Whether a request may go ahead.
     *
     * @param allowed whether it may
     * @param retryAfterSeconds when it may not, the {@code Retry-After} to answer with
     */
    record RateLimitDecision(boolean allowed, int retryAfterSeconds) {
        /** Allowed. */
        public static final RateLimitDecision ALLOW = new RateLimitDecision(true, 0);
    }
}
