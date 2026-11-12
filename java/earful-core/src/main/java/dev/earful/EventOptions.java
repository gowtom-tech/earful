package dev.earful;

import java.time.Duration;

/**
 * Settings for report events and their relay (docs/events.md). Build with {@link #builder(String)};
 * every setting but the source has the default the other implementations use.
 */
public final class EventOptions {
    private final String source;
    private final int batchSize;
    private final int maxAttempts;
    private final Duration lease;
    private final Duration publishTimeout;
    private final Duration backoffBase;
    private final Duration backoffMax;
    private final Duration interval;

    private EventOptions(Builder b) {
        this.source = b.source;
        this.batchSize = b.batchSize;
        this.maxAttempts = b.maxAttempts;
        this.lease = b.lease;
        this.publishTimeout = b.publishTimeout;
        this.backoffBase = b.backoffBase;
        this.backoffMax = b.backoffMax;
        this.interval = b.interval;
    }

    /**
     * A builder with the defaults.
     *
     * @param source the CloudEvents {@code source}: who emits the events, e.g. {@code
     *     https://shop.example}
     */
    public static Builder builder(String source) {
        return new Builder(source);
    }

    /** The CloudEvents {@code source}. */
    public String source() {
        return source;
    }

    /** Deliveries leased per publisher per pass. Default 20. */
    public int batchSize() {
        return batchSize;
    }

    /** Attempts before a delivery is dead. Default 10 (about a day of backoff). */
    public int maxAttempts() {
        return maxAttempts;
    }

    /** How long a lease lasts; longer than {@link #publishTimeout()}. Default 2 minutes. */
    public Duration lease() {
        return lease;
    }

    /** Per-publish time limit. Default 30 seconds. */
    public Duration publishTimeout() {
        return publishTimeout;
    }

    /** First retry delay; doubles each attempt, with jitter. Default 3 minutes. */
    public Duration backoffBase() {
        return backoffBase;
    }

    /** Longest retry delay. Default 12 hours. */
    public Duration backoffMax() {
        return backoffMax;
    }

    /** Pause between passes when there was nothing more to do. Default 5 seconds. */
    public Duration interval() {
        return interval;
    }

    /** Builds {@link EventOptions}. */
    public static final class Builder {
        private final String source;
        private int batchSize = 20;
        private int maxAttempts = 10;
        private Duration lease = Duration.ofMinutes(2);
        private Duration publishTimeout = Duration.ofSeconds(30);
        private Duration backoffBase = Duration.ofMinutes(3);
        private Duration backoffMax = Duration.ofHours(12);
        private Duration interval = Duration.ofSeconds(5);

        Builder(String source) {
            this.source = source;
        }

        /** Deliveries leased per publisher per pass. */
        public Builder batchSize(int batchSize) {
            this.batchSize = batchSize;
            return this;
        }

        /** Attempts before a delivery is dead. */
        public Builder maxAttempts(int maxAttempts) {
            this.maxAttempts = maxAttempts;
            return this;
        }

        /** How long a lease lasts. */
        public Builder lease(Duration lease) {
            this.lease = lease;
            return this;
        }

        /** Per-publish time limit. */
        public Builder publishTimeout(Duration publishTimeout) {
            this.publishTimeout = publishTimeout;
            return this;
        }

        /** First retry delay. */
        public Builder backoffBase(Duration backoffBase) {
            this.backoffBase = backoffBase;
            return this;
        }

        /** Longest retry delay. */
        public Builder backoffMax(Duration backoffMax) {
            this.backoffMax = backoffMax;
            return this;
        }

        /** Pause between passes when there was nothing more to do. */
        public Builder interval(Duration interval) {
            this.interval = interval;
            return this;
        }

        /**
         * The options.
         *
         * @throws IllegalArgumentException for an empty source, a lease no longer than the publish
         *     timeout (a slow publish would be sent twice), or a batch size or attempt limit under
         *     1
         */
        public EventOptions build() {
            if (source.isEmpty()) {
                throw new IllegalArgumentException(
                        "Earful events need a source, e.g. the site's https URL.");
            }
            if (publishTimeout.compareTo(lease) >= 0) {
                throw new IllegalArgumentException(
                        "Earful events: the lease must be longer than the publish timeout, or a slow publish is sent twice.");
            }
            if (maxAttempts < 1 || batchSize < 1) {
                throw new IllegalArgumentException(
                        "Earful events: maxAttempts and batchSize must be at least 1.");
            }
            return new EventOptions(this);
        }
    }
}
