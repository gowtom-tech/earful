package dev.earful;

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.Meter;
import io.opentelemetry.api.metrics.ObservableDoubleGauge;
import io.opentelemetry.api.metrics.ObservableLongGauge;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.propagation.TextMapGetter;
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
import java.util.concurrent.ConcurrentHashMap;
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

    private static final AttributeKey<String> PUBLISHER = AttributeKey.stringKey("publisher");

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
    private final Telemetry telemetry;

    /** The stats last read, per publisher, which the gauges report. */
    private final Map<String, OutboxStats> lastStats = new ConcurrentHashMap<>();

    /** Unregisters each gauge. */
    private final List<Runnable> gauges;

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
        this.telemetry = b.telemetry;
        this.gauges = registerGauges(telemetry.meter());
    }

    /**
     * The gauges {@code earful.events.pending}, {@code .dead} and {@code .oldest_pending_age}, by
     * publisher, from the stats last read; registered once, on the OpenTelemetry the relay was
     * built with (the global one as it is then, by default).
     */
    private List<Runnable> registerGauges(Meter meter) {
        ObservableLongGauge pending =
                meter.gaugeBuilder("earful.events.pending")
                        .ofLongs()
                        .setDescription("Deliveries not made yet.")
                        .buildWithCallback(
                                m -> lastStats.forEach((p, s) -> m.record(s.pending(), tag(p))));
        ObservableLongGauge dead =
                meter.gaugeBuilder("earful.events.dead")
                        .ofLongs()
                        .setDescription("Dead deliveries waiting for a re-drive.")
                        .buildWithCallback(
                                m -> lastStats.forEach((p, s) -> m.record(s.dead(), tag(p))));
        ObservableDoubleGauge age =
                meter.gaugeBuilder("earful.events.oldest_pending_age")
                        .setUnit("s")
                        .setDescription("Age of the oldest delivery not made yet.")
                        .buildWithCallback(
                                m -> lastStats.forEach((p, s) -> m.record(ageOf(s), tag(p))));
        return List.of(pending::close, dead::close, age::close);
    }

    private double ageOf(OutboxStats stats) {
        Instant oldest = stats.oldestPendingAt();
        return oldest == null ? 0.0 : Duration.between(oldest, clock.instant()).toMillis() / 1000.0;
    }

    private static Attributes tag(String publisher) {
        return Attributes.of(PUBLISHER, publisher);
    }

    private void count(String counter, String description, EventPublisher publisher) {
        telemetry
                .meter()
                .counterBuilder(counter)
                .setDescription(description)
                .build()
                .add(1, tag(publisher.name()));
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
            OutboxStats current = store.outboxStats(p.name());
            stats.put(p.name(), current);
            lastStats.put(p.name(), current);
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
     * attempt, and the loops end. Waits for them, at most a publish timeout each. Its gauges stop
     * reporting.
     */
    @Override
    public void close() {
        stopping.set(true);
        stopSignal.countDown();
        gauges.forEach(Runnable::run);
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
        Failure failure = sendInSpan(publisher, delivery.entry());
        return failure == null
                ? recordSuccess(publisher, delivery)
                : recordFailure(publisher, delivery, failure);
    }

    /**
     * One producer span per delivery, a child of the trace the event carries (its traceparent): the
     * delivery sits in the visitor's trace, however much later the relay sends it.
     */
    private @Nullable Failure sendInSpan(EventPublisher publisher, OutboxEntry e) {
        Span span =
                telemetry.start("earful.event.deliver", SpanKind.PRODUCER, traceOf(e.payload()));
        span.setAttribute("messaging.system", "earful");
        span.setAttribute("messaging.operation.type", "send");
        span.setAttribute("messaging.destination.name", publisher.name());
        span.setAttribute("messaging.message.id", e.eventId());
        span.setAttribute("earful.event.type", e.type());
        span.setAttribute("earful.report.id", e.reportId().toString());
        try {
            Failure failure =
                    send(
                            publisher,
                            new OutboxEvent(e.eventId(), e.type(), e.reportId(), e.payload()),
                            Context.current().with(span));
            if (failure != null) {
                Telemetry.fail(span, failure.message());
            }
            return failure;
        } finally {
            span.end();
        }
    }

    /**
     * The trace an event carries (its CloudEvents traceparent and tracestate) as a parent; the root
     * context when it has none, so the delivery never joins whatever trace happens to be current.
     */
    private static Context traceOf(String payload) {
        Object event;
        try {
            event = EventJsonReader.parse(payload);
        } catch (IllegalArgumentException e) {
            // Not JSON: an event type of someone else's, delivered in a trace of its own.
            return Context.root();
        }
        if (!(event instanceof Map<?, ?> fields)) {
            return Context.root();
        }
        return W3CTraceContextPropagator.getInstance()
                .extract(Context.root(), fields, TRACE_FIELDS);
    }

    /** Reads the string fields traceparent and tracestate of a parsed event. */
    private static final TextMapGetter<Map<?, ?>> TRACE_FIELDS =
            (carrier, key) ->
                    carrier != null && carrier.get(key) instanceof String value ? value : null;

    /** Publishes on a thread of its own, interrupted at the publish timeout; null when accepted. */
    private @Nullable Failure send(EventPublisher publisher, OutboxEvent event, Context context) {
        FutureTask<@Nullable Void> task =
                new FutureTask<>(
                        context.wrap(
                                () -> {
                                    publisher.publish(event);
                                    return null;
                                }));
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
                count("earful.events.delivered", "Events accepted by a publisher.", publisher);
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
        count("earful.events.dead_lettered", "Deliveries given up on.", publisher);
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
        count("earful.events.failed", "Failed deliveries that will be retried.", publisher);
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
        Telemetry telemetry = new Telemetry(null);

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

        /**
         * The OpenTelemetry for the delivery spans and the earful.events.* instruments; by default
         * {@code GlobalOpenTelemetry} as it is when built. The gauges are registered on it once.
         */
        public Builder openTelemetry(OpenTelemetry openTelemetry) {
            this.telemetry = new Telemetry(openTelemetry);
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
