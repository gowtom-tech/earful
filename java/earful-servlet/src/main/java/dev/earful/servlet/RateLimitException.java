package dev.earful.servlet;

/** Thrown when the feedback rate limit has been exceeded. */
final class RateLimitException extends Exception {
    private static final long serialVersionUID = 1L;

    private final int retryAfterSeconds;

    RateLimitException(int retryAfterSeconds) {
        super("rate limit exceeded");
        this.retryAfterSeconds = retryAfterSeconds;
    }

    int retryAfterSeconds() {
        return retryAfterSeconds;
    }
}
