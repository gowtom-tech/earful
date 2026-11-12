package dev.earful;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The transactional outbox (docs/events.md): deliveries are written <b>in the same write</b> as the
 * report or status change they describe, one per (event, publisher), so a failing target never
 * blocks or duplicates the others. The PostgreSQL and memory stores implement it.
 *
 * <p>The outcomes ({@link #markDelivered}, {@link #markFailed}, {@link #markDead}, {@link
 * #release}) apply only while the delivery is still pending under the lease token its claim
 * returned, and say whether they did: false means another claim holds it now (the lease ran out),
 * or it was already recorded.
 */
public interface OutboxStore extends TriageStore {
    /** Saves the report and its deliveries atomically; throws (storing neither) when it cannot. */
    void saveWithEvents(FeedbackReport report, List<OutboxEntry> entries);

    /**
     * Sets the status and writes the deliveries {@code entries} returns, atomically, or returns
     * false when there is no such report. {@code entries} gets the change as the store sees it
     * (without details) and may return none; the change's sequence is spent only when it returns
     * some.
     */
    boolean setStatusWithEvents(
            UUID id,
            String status,
            @Nullable String resolution,
            Function<StatusChange, List<OutboxEntry>> entries);

    /**
     * Leases up to {@code limit} deliveries for {@code publisher} due at {@code now}, oldest first,
     * until {@code now + lease}, counting the attempt.
     */
    List<ClaimedDelivery> claimPending(String publisher, int limit, Instant now, Duration lease);

    /** Records a delivery, if {@code lease} still holds it. */
    boolean markDelivered(String eventId, String publisher, String lease, Instant at);

    /** Releases the lease and schedules the next attempt, if {@code lease} still holds it. */
    boolean markFailed(
            String eventId,
            String publisher,
            String lease,
            String lastError,
            Instant nextAttemptAt);

    /**
     * Gives up, if {@code lease} still holds it: the delivery stays, dead, until it is re-driven.
     */
    boolean markDead(String eventId, String publisher, String lease, String lastError, Instant at);

    /**
     * Hands a leased delivery back unsent: due as before, the claim's attempt not counted, the last
     * error kept. For a relay that stops, or whose lease is too short for another publish.
     */
    boolean release(String eventId, String publisher, String lease);

    /**
     * Makes matching dead deliveries pending again, due at {@code now}, attempts reset.
     *
     * @return how many
     */
    int redrive(RedriveFilter filter, Instant now);

    /**
     * Deletes deliveries delivered strictly before {@code before}. Pending and dead deliveries, and
     * reports, are never removed. For a host to run on a schedule.
     *
     * @return how many
     * @throws UnsupportedOperationException from a store that cannot purge
     */
    default int purgeDelivered(Instant before) {
        throw new UnsupportedOperationException(
                getClass().getSimpleName() + " cannot purge delivered events.");
    }

    /** Pending and dead counts and the oldest pending delivery. */
    OutboxStats outboxStats(String publisher);
}
