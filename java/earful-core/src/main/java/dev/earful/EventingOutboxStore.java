package dev.earful;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;
import java.util.function.Supplier;
import org.jspecify.annotations.Nullable;

/**
 * The store {@link EventingStore#wrap} returns: saves and status changes write one delivery per
 * publisher through the wrapped outbox; everything else is the wrapped store's.
 */
final class EventingOutboxStore implements OutboxStore {
    private final OutboxStore inner;
    private final List<EventPublisher> publishers;
    private final String source;
    private final Clock clock;
    private final Supplier<@Nullable EventTraceContext> traceContext;

    EventingOutboxStore(
            OutboxStore inner,
            List<EventPublisher> publishers,
            String source,
            Clock clock,
            Supplier<@Nullable EventTraceContext> traceContext) {
        this.inner = inner;
        this.publishers = publishers;
        this.source = source;
        this.clock = clock;
        this.traceContext = traceContext;
    }

    /** The report and a created event per publisher, each with its own reply-email choice. */
    @Override
    public void save(FeedbackReport report) {
        EventTraceContext trace = traceContext.get();
        Instant createdAt = clock.instant();
        String id = ReportEvents.eventId(report.id(), ReportEventTypes.CREATED, 1);
        List<OutboxEntry> entries =
                publishers.stream()
                        .map(
                                p ->
                                        new OutboxEntry(
                                                id,
                                                p.name(),
                                                ReportEventTypes.CREATED,
                                                report.id(),
                                                ReportEvents.created(
                                                        report,
                                                        source,
                                                        p.includeContactEmail(),
                                                        trace),
                                                createdAt))
                        .toList();
        inner.saveWithEvents(report, entries);
    }

    /**
     * The status and, when it changes, a status-changed event per publisher carrying {@code
     * details}. Setting the same status again sends nothing.
     */
    @Override
    public boolean setStatus(
            UUID id,
            String status,
            @Nullable String resolution,
            @Nullable StatusChangeDetails details) {
        // Read now, in the caller's context: the store may run the callback somewhere else.
        EventTraceContext trace = traceContext.get();
        return inner.setStatusWithEvents(
                id, status, resolution, change -> statusEntries(change, details, trace));
    }

    private List<OutboxEntry> statusEntries(
            StatusChange change,
            @Nullable StatusChangeDetails details,
            @Nullable EventTraceContext trace) {
        if (change.previousStatus().equals(change.status())) {
            return List.of();
        }
        StatusChange described =
                new StatusChange(
                        change.reportId(),
                        change.previousStatus(),
                        change.status(),
                        change.resolution(),
                        change.changedAt(),
                        change.sequence(),
                        details);
        String payload = ReportEvents.statusChanged(described, source, trace);
        String eventId =
                ReportEvents.eventId(
                        change.reportId(), ReportEventTypes.STATUS_CHANGED, change.sequence());
        Instant createdAt = clock.instant();
        return publishers.stream()
                .map(
                        p ->
                                new OutboxEntry(
                                        eventId,
                                        p.name(),
                                        ReportEventTypes.STATUS_CHANGED,
                                        change.reportId(),
                                        payload,
                                        createdAt))
                .toList();
    }

    @Override
    public List<FeedbackReport> list(@Nullable String status, int limit) {
        return inner.list(status, limit);
    }

    @Override
    public Optional<FeedbackReport> find(String idOrPrefix) {
        return inner.find(idOrPrefix);
    }

    @Override
    public AnonymizeResult anonymizeReporter(String reporterId) {
        return inner.anonymizeReporter(reporterId);
    }

    @Override
    public void saveWithEvents(FeedbackReport report, List<OutboxEntry> entries) {
        inner.saveWithEvents(report, entries);
    }

    @Override
    public boolean setStatusWithEvents(
            UUID id,
            String status,
            @Nullable String resolution,
            Function<StatusChange, List<OutboxEntry>> entries) {
        return inner.setStatusWithEvents(id, status, resolution, entries);
    }

    @Override
    public List<ClaimedDelivery> claimPending(
            String publisher, int limit, Instant now, Duration lease) {
        return inner.claimPending(publisher, limit, now, lease);
    }

    @Override
    public boolean markDelivered(String eventId, String publisher, String lease, Instant at) {
        return inner.markDelivered(eventId, publisher, lease, at);
    }

    @Override
    public boolean markFailed(
            String eventId,
            String publisher,
            String lease,
            String lastError,
            Instant nextAttemptAt) {
        return inner.markFailed(eventId, publisher, lease, lastError, nextAttemptAt);
    }

    @Override
    public boolean markDead(
            String eventId, String publisher, String lease, String lastError, Instant at) {
        return inner.markDead(eventId, publisher, lease, lastError, at);
    }

    @Override
    public boolean release(String eventId, String publisher, String lease) {
        return inner.release(eventId, publisher, lease);
    }

    @Override
    public int redrive(RedriveFilter filter, Instant now) {
        return inner.redrive(filter, now);
    }

    @Override
    public int purgeDelivered(Instant before) {
        return inner.purgeDelivered(before);
    }

    @Override
    public OutboxStats outboxStats(String publisher) {
        return inner.outboxStats(publisher);
    }
}
