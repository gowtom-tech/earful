package dev.earful;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Collections;
import java.util.EnumMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.DoubleSupplier;
import org.jspecify.annotations.Nullable;

/**
 * Moves events from the outbox to each publisher, at least once (docs/events.md): leases,
 * exponential backoff with jitter, dead-lettering after {@link EventOptions#maxAttempts()}. Each
 * publisher is relayed on its own, so a slow or failing one never holds up the others.
 *
 * <p>{@link #start()} runs one background loop per publisher (virtual threads); {@link #close()}
 * stops them and hands back what was leased but not sent. On a host without long-running work (a
 * scheduled job), call {@link #relayOnce()} instead. Each failed attempt is logged as a warning, a
 * dead delivery once as an error, on the System.Logger {@code dev.earful} by default.
 */
public final class EventRelay implements AutoCloseable {
    /** Waits between passes; tests pass one that moves a test clock instead. */
    @FunctionalInterface
    public interface Sleeper {
        /**
         * Waits for {@code duration}, or less.
         *
         * @throws InterruptedException when interrupted
         */
        void sleep(Duration duration) throws InterruptedException;
    }

    /** What happened to one claimed delivery. */
    private enum Outcome {
        DELIVERED,
        FAILED,
        DEAD,
        RELEASED,
        NONE
    }

    /** A publish that failed: what to record, and what to log. */
    private record Failure(String message, @Nullable Throwable cause) {}

    private final OutboxStore store;
    private final List<EventPublisher> publishers;
    private final EventOptions options;
    private final Clock clock;
    private final DoubleSupplier random;
    private final Sleeper sleeper;
    private final Consumer<Map<String, OutboxStats>> onStats;
    private final System.Logger logger;
    private final AtomicBoolean started = new AtomicBoolean();
    private final AtomicBoolean stopping = new AtomicBoolean();
    private final CountDownLatch stopSignal = new CountDownLatch(1);
    private final List<Thread> loops = new CopyOnWriteArrayList<>();

    private EventRelay(Builder b) {
        this.store = EventingStore.requireOutbox(b.store, b.publishers);
        this.publishers = List.copyOf(b.publishers);
        this.options = b.options;
        this.clock = b.clock;
        this.random = b.random;
        Sleeper given = b.sleeper;
        this.sleeper = given != null ? given : this::waitForStop;
        this.onStats = b.onStats;
        this.logger = b.logger;
    }

    /**
     * A builder for a relay of {@code store}'s outbox to {@code publishers}: the same store and
     * publishers given to {@link EventingStore#wrap}.
     */
    public static Builder builder(
            FeedbackStore store, List<? extends EventPublisher> publishers, EventOptions options) {
        return new Builder(store, publishers, options);
    }

    /** The publishers relayed to. */
    public List<EventPublisher> publishers() {
        return publishers;
    }

    /**
     * The delay before the next attempt: {@code base * 2^(attempts-1)}, capped at {@code max},
     * scaled by a random factor in [0.5, 1) from {@code random} in [0, 1).
     */
    public static Duration backoffDelay(int attempts, Duration base, Duration max, double random) {
        double exponential =
                Math.min(
                        (double) max.toMillis(),
                        (double) base.toMillis() * Math.pow(2, Math.max(0, attempts - 1)));
        return Duration.ofMillis(Math.round(exponential * (0.5 + random / 2)));
    }

    /**
     * One pass: leases due deliveries for each publisher, in parallel, publishes and records them.
     * After {@link #close()}, what is leased but not yet sent is handed back.
     *
     * @return what the pass did, by publisher name, in the publishers' order
     * @throws InterruptedException when interrupted while waiting for the passes
     */
    public Map<String, PublisherPass> relayOnce() throws InterruptedException {
        Map<String, Future<PublisherPass>> running = new LinkedHashMap<>();
        try (ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor()) {
            for (EventPublisher p : publishers) {
                running.put(p.name(), pool.submit(() -> pass(p)));
            }
            Map<String, PublisherPass> passes = new LinkedHashMap<>();
            for (Map.Entry<String, Future<PublisherPass>> e : running.entrySet()) {
                passes.put(e.getKey(), finished(e.getValue()));
            }
            return Collections.unmodifiableMap(passes);
        }
    }

    private static PublisherPass finished(Future<PublisherPass> pass) throws InterruptedException {
        try {
            return pass.get();
        } catch (ExecutionException e) {
            // A pass records every failure it meets; this is an Error, or a bug.
            throw new IllegalStateException("An Earful relay pass failed", e);
        }
    }

    /**
     * What is waiting, per publisher: pending and dead counts and the oldest pending delivery.
     * Alert on the oldest pending one.
     */
    public Map<String, OutboxStats> stats() {
        Map<String, OutboxStats> stats = new LinkedHashMap<>();
        for (EventPublisher p : publishers) {
            stats.put(p.name(), store.outboxStats(p.name()));
        }
        return Collections.unmodifiableMap(stats);
    }

    /**
     * Starts one background loop per publisher, each on its own schedule: a pass, then another at
     * once while full batches keep coming, else a pause of {@link EventOptions#interval()}.
     *
     * @throws IllegalStateException when started before, or closed
     */
    public void start() {
        if (stopping.get() || !started.compareAndSet(false, true)) {
            throw new IllegalStateException("This Earful relay was started or closed already.");
        }
        for (EventPublisher p : publishers) {
            loops.add(Thread.ofVirtual().name("earful-relay-" + p.name()).start(() -> loop(p)));
        }
    }

    /**
     * Stops: passes in progress hand back what they leased but had not sent, without spending an
     * attempt, and the loops end. Waits for them, at most a publish timeout each.
     */
    @Override
    public void close() {
        stopping.set(true);
        stopSignal.countDown();
        for (Thread loop : loops) {
            try {
                loop.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private void loop(EventPublisher publisher) {
        while (!stopping.get()) {
            if (!runPass(publisher) && !pause()) {
                return;
            }
        }
    }

    /** One pass and a stats refresh; true when more may be waiting. */
    private boolean runPass(EventPublisher publisher) {
        PublisherPass pass = pass(publisher);
        try {
            onStats.accept(stats());
        } catch (RuntimeException e) {
            // The store's own failures were logged by the pass; this refresh is just skipped.
            logger.log(System.Logger.Level.DEBUG, "Earful could not read the outbox stats", e);
        }
        // More may be waiting; not when everything claimed was handed back, which would only spin.
        return pass.claimed() == options.batchSize() && pass.released() < pass.claimed();
    }

    /** False when interrupted. */
    private boolean pause() {
        try {
            sleeper.sleep(options.interval());
            return true;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private void waitForStop(Duration duration) throws InterruptedException {
        if (stopSignal.await(duration.toNanos(), TimeUnit.NANOSECONDS)) {
            logger.log(System.Logger.Level.DEBUG, "Earful relay stopping");
        }
    }

    /** One pass for one publisher. */
    PublisherPass pass(EventPublisher publisher) {
        Instant claimedAt = clock.instant();
        List<ClaimedDelivery> claimed;
        try {
            claimed =
                    store.claimPending(
                            publisher.name(), options.batchSize(), claimedAt, options.lease());
        } catch (RuntimeException e) {
            logger.log(
                    System.Logger.Level.WARNING,
                    "Earful could not read the event outbox for " + publisher.name(),
                    e);
            return new PublisherPass(0, 0, 0, 0, 0);
        }
        Instant leaseEnds = claimedAt.plus(options.lease());
        Map<Outcome, Integer> outcomes = new EnumMap<>(Outcome.class);
        for (ClaimedDelivery delivery : claimed) {
            // Stopping, or a publish running to its timeout would outlast the lease (and another
            // relay could claim and send the event meanwhile): hand it back now for the next
            // claim, attempt not spent.
            Outcome outcome =
                    stopping.get() || tooLate(leaseEnds)
                            ? release(publisher, delivery)
                            : publishOne(publisher, delivery);
            outcomes.merge(outcome, 1, Integer::sum);
        }
        return new PublisherPass(
                claimed.size(),
                outcomes.getOrDefault(Outcome.DELIVERED, 0),
                outcomes.getOrDefault(Outcome.FAILED, 0),
                outcomes.getOrDefault(Outcome.DEAD, 0),
                outcomes.getOrDefault(Outcome.RELEASED, 0));
    }

    private boolean tooLate(Instant leaseEnds) {
        return Duration.between(clock.instant(), leaseEnds).compareTo(options.publishTimeout()) < 0;
    }

    private Outcome release(EventPublisher publisher, ClaimedDelivery delivery) {
        try {
            return store.release(delivery.entry().eventId(), publisher.name(), delivery.lease())
                    ? Outcome.RELEASED
                    : Outcome.NONE;
        } catch (RuntimeException e) {
            // The lease runs out on its own.
            return Outcome.NONE;
        }
    }

    private Outcome publishOne(EventPublisher publisher, ClaimedDelivery delivery) {
        OutboxEntry e = delivery.entry();
        Failure failure =
                send(publisher, new OutboxEvent(e.eventId(), e.type(), e.reportId(), e.payload()));
        return failure == null
                ? recordSuccess(publisher, delivery)
                : recordFailure(publisher, delivery, failure);
    }

    /** Publishes on a thread of its own, interrupted at the publish timeout; null when accepted. */
    private @Nullable Failure send(EventPublisher publisher, OutboxEvent event) {
        FutureTask<@Nullable Void> task =
                new FutureTask<>(
                        () -> {
                            publisher.publish(event);
                            return null;
                        });
        Thread.ofVirtual().name("earful-publish-" + publisher.name()).start(task);
        Duration timeout = options.publishTimeout();
        try {
            task.get(timeout.toNanos(), TimeUnit.NANOSECONDS);
            return null;
        } catch (TimeoutException e) {
            task.cancel(true);
            return new Failure("timed out after " + seconds(timeout) + " s", null);
        } catch (ExecutionException e) {
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            String message = cause.getMessage();
            return new Failure(message != null ? message : cause.getClass().getName(), cause);
        } catch (InterruptedException e) {
            task.cancel(true);
            Thread.currentThread().interrupt();
            return new Failure("interrupted", e);
        }
    }

    /** Seconds with at most one decimal, as .NET's relay writes them: 30, 0.1. */
    private static String seconds(Duration d) {
        return BigDecimal.valueOf(d.toMillis())
                .movePointLeft(3)
                .setScale(1, RoundingMode.HALF_UP)
                .stripTrailingZeros()
                .toPlainString();
    }

    private Outcome recordSuccess(EventPublisher publisher, ClaimedDelivery delivery) {
        String eventId = delivery.entry().eventId();
        try {
            if (store.markDelivered(eventId, publisher.name(), delivery.lease(), clock.instant())) {
                return Outcome.DELIVERED;
            }
            leaseLost(publisher, eventId);
            return Outcome.RELEASED;
        } catch (RuntimeException e) {
            // Sent but not recorded: it will be sent again. Consumers deduplicate by id.
            recordFailed(publisher, eventId, e);
            return Outcome.NONE;
        }
    }

    private Outcome recordFailure(
            EventPublisher publisher, ClaimedDelivery delivery, Failure failure) {
        try {
            return delivery.attempts() >= options.maxAttempts()
                    ? markDead(publisher, delivery, failure)
                    : markFailed(publisher, delivery, failure);
        } catch (RuntimeException e) {
            recordFailed(publisher, delivery.entry().eventId(), e);
            return Outcome.FAILED;
        }
    }

    private Outcome markDead(EventPublisher publisher, ClaimedDelivery delivery, Failure failure) {
        String eventId = delivery.entry().eventId();
        if (!store.markDead(
                eventId, publisher.name(), delivery.lease(), failure.message(), clock.instant())) {
            leaseLost(publisher, eventId);
            return Outcome.RELEASED;
        }
        logger.log(
                System.Logger.Level.ERROR,
                "Earful gave up on event "
                        + eventId
                        + " for "
                        + publisher.name()
                        + " after "
                        + delivery.attempts()
                        + " attempts; re-drive it once the target is fixed: "
                        + failure.message(),
                failure.cause());
        return Outcome.DEAD;
    }

    private Outcome markFailed(
            EventPublisher publisher, ClaimedDelivery delivery, Failure failure) {
        String eventId = delivery.entry().eventId();
        Instant next =
                clock.instant()
                        .plus(
                                backoffDelay(
                                        delivery.attempts(),
                                        options.backoffBase(),
                                        options.backoffMax(),
                                        random.getAsDouble()));
        if (!store.markFailed(
                eventId, publisher.name(), delivery.lease(), failure.message(), next)) {
            leaseLost(publisher, eventId);
            return Outcome.RELEASED;
        }
        logger.log(
                System.Logger.Level.WARNING,
                "Earful event "
                        + eventId
                        + " failed for "
                        + publisher.name()
                        + " (attempt "
                        + delivery.attempts()
                        + "); retrying at "
                        + next
                        + ": "
                        + failure.message());
        return Outcome.FAILED;
    }

    private void leaseLost(EventPublisher publisher, String eventId) {
        logger.log(
                System.Logger.Level.WARNING,
                "Earful event "
                        + eventId
                        + "'s lease for "
                        + publisher.name()
                        + " ran out while it was being published; it may be sent again");
    }

    private void recordFailed(EventPublisher publisher, String eventId, RuntimeException e) {
        logger.log(
                System.Logger.Level.WARNING,
                "Earful could not record the outcome of event "
                        + eventId
                        + " for "
                        + publisher.name()
                        + "; it will be sent again",
                e);
    }

    /** Builds an {@link EventRelay}. */
    public static final class Builder {
        final FeedbackStore store;
        final List<? extends EventPublisher> publishers;
        final EventOptions options;
        Clock clock = Clock.systemUTC();
        DoubleSupplier random = () -> ThreadLocalRandom.current().nextDouble();
        @Nullable Sleeper sleeper;
        Consumer<Map<String, OutboxStats>> onStats = stats -> {};
        System.Logger logger = System.getLogger("dev.earful");

        Builder(
                FeedbackStore store,
                List<? extends EventPublisher> publishers,
                EventOptions options) {
            this.store = store;
            this.publishers = publishers;
            this.options = options;
        }

        /** The clock for leases, retries and outcomes. */
        public Builder clock(Clock clock) {
            this.clock = clock;
            return this;
        }

        /** The jitter, in [0, 1). */
        public Builder random(DoubleSupplier random) {
            this.random = random;
            return this;
        }

        /**
         * How the loops wait between passes. By default a wait {@link #close()} ends at once; one
         * given here must return promptly, or closing waits for it.
         */
        public Builder sleeper(Sleeper sleeper) {
            this.sleeper = sleeper;
            return this;
        }

        /**
         * Called by each loop after each pass with what is waiting, per publisher, e.g. to set
         * gauges.
         */
        public Builder onStats(Consumer<Map<String, OutboxStats>> onStats) {
            this.onStats = onStats;
            return this;
        }

        /** Where it logs; System.Logger {@code dev.earful} by default. */
        public Builder logger(System.Logger logger) {
            this.logger = logger;
            return this;
        }

        /**
         * The relay.
         *
         * @throws IllegalStateException when the store has no outbox, or two publishers share a
         *     name, or one has none
         */
        public EventRelay build() {
            return new EventRelay(this);
        }
    }
}
