package dev.earful;

import java.time.Clock;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Supplier;
import org.jspecify.annotations.Nullable;

/**
 * Makes saves and status changes write their events in the same write (docs/events.md, design note
 * 1). Use the store it returns everywhere: for the {@link FeedbackService} and for triage. A status
 * changed through the raw store sends no event.
 */
public final class EventingStore {
    private EventingStore() {}

    /**
     * As {@link #wrap(FeedbackStore, List, EventOptions, Clock, Supplier)}, with the trace of the
     * current OpenTelemetry span ({@link EarfulTelemetry#currentTraceContext()}): none without
     * OpenTelemetry, so events then look as before.
     */
    public static FeedbackStore wrap(
            FeedbackStore store, List<? extends EventPublisher> publishers, EventOptions options) {
        return wrap(
                store,
                publishers,
                options,
                Clock.systemUTC(),
                EarfulTelemetry::currentTraceContext);
    }

    /**
     * The store to use everywhere. With no publishers it is {@code store} itself; with publishers
     * it is an {@link OutboxStore} whose {@code save} writes a created event per publisher and
     * whose {@code setStatus} writes a status-changed event per publisher when the status changes,
     * carrying the details' actor, reason and links.
     *
     * @param clock when deliveries are written
     * @param traceContext the trace of the work in progress, read when an event is written; null
     *     for none. {@code EarfulTelemetry::currentTraceContext} reads the current OpenTelemetry
     *     span.
     * @throws IllegalStateException when publishers are configured and {@code store} has no outbox
     *     (tasks never fall back to best effort), or two publishers share a name, or one has none
     */
    public static FeedbackStore wrap(
            FeedbackStore store,
            List<? extends EventPublisher> publishers,
            EventOptions options,
            Clock clock,
            Supplier<@Nullable EventTraceContext> traceContext) {
        if (publishers.isEmpty()) {
            return store;
        }
        return new EventingOutboxStore(
                requireOutbox(store, publishers),
                List.copyOf(publishers),
                options.source(),
                clock,
                traceContext);
    }

    /** Fails loudly: tasks never fall back to best effort. */
    static OutboxStore requireOutbox(
            FeedbackStore store, List<? extends EventPublisher> publishers) {
        if (!(store instanceof OutboxStore outbox)) {
            throw new IllegalStateException(
                    "Earful event publishers ("
                            + String.join(
                                    ", ", publishers.stream().map(EventPublisher::name).toList())
                            + ") are configured, but the store "
                            + store.getClass().getSimpleName()
                            + " has no outbox. Use a store that implements OutboxStore"
                            + " (PostgreSQL or the memory store), or remove the publishers.");
        }
        Set<String> names = new HashSet<>();
        for (EventPublisher p : publishers) {
            if (p.name().isEmpty()) {
                throw new IllegalStateException("Every Earful event publisher needs a name.");
            }
            if (!names.add(p.name())) {
                throw new IllegalStateException(
                        "Two Earful event publishers are both named \"" + p.name() + "\".");
            }
        }
        return outbox;
    }
}
