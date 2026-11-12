package dev.earful.testing;

import dev.earful.AnonymizeResult;
import dev.earful.ClaimedDelivery;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.OutboxEntry;
import dev.earful.OutboxStats;
import dev.earful.OutboxStore;
import dev.earful.RedriveFilter;
import dev.earful.ReportEvents;
import dev.earful.ReportRef;
import dev.earful.StatusChange;
import dev.earful.StatusChangeDetails;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Predicate;
import org.jspecify.annotations.Nullable;

/**
 * Reports, and their event outbox, in memory. For tests and local development: everything is lost
 * on restart. {@link #reports} is public, and {@link #deliveries()} open, so tests can look inside.
 */
public final class MemoryFeedbackStore implements OutboxStore {
    /** Every stored report by id. */
    public final Map<UUID, FeedbackReport> reports = new ConcurrentHashMap<>();

    /** One lock for the outbox and status changes, as one database transaction would be. */
    private final ReentrantLock gate = new ReentrantLock();

    private final Map<DeliveryKey, MemoryDelivery> outbox = new LinkedHashMap<>();
    private final Map<UUID, Integer> statusChanges = new HashMap<>();
    private long written;

    private record DeliveryKey(String eventId, String publisher) {}

    @Override
    public void save(FeedbackReport report) {
        saveWithEvents(report, List.of());
    }

    /** Refuses a report whose id is stored, or a delivery that exists, storing neither. */
    @Override
    public void saveWithEvents(FeedbackReport report, List<OutboxEntry> entries) {
        gate.lock();
        try {
            // Like a database's primary key: a second report with the same id is refused, never
            // merged.
            if (reports.containsKey(report.id())) {
                throw new IllegalStateException(
                        "A report with id " + report.id() + " is already stored.");
            }
            refuseExisting(entries);
            reports.put(report.id(), report);
            entries.forEach(this::add);
        } finally {
            gate.unlock();
        }
    }

    @Override
    public boolean setStatusWithEvents(
            UUID id,
            String status,
            @Nullable String resolution,
            Function<StatusChange, List<OutboxEntry>> entries) {
        gate.lock();
        try {
            FeedbackReport report = reports.get(id);
            if (report == null) {
                return false;
            }
            int sequence = statusChanges.getOrDefault(id, 0) + 1;
            Instant changedAt = Instant.now();
            List<OutboxEntry> toWrite =
                    entries.apply(
                            new StatusChange(
                                    id,
                                    report.status(),
                                    status,
                                    resolution,
                                    changedAt,
                                    sequence,
                                    null));
            refuseExisting(toWrite);
            reports.put(id, withStatus(report, status, resolution, changedAt));
            if (!toWrite.isEmpty()) {
                statusChanges.put(id, sequence);
                toWrite.forEach(this::add);
            }
            return true;
        } finally {
            gate.unlock();
        }
    }

    private void refuseExisting(List<OutboxEntry> entries) {
        java.util.Set<DeliveryKey> seen = new java.util.HashSet<>();
        for (OutboxEntry e : entries) {
            DeliveryKey key = new DeliveryKey(e.eventId(), e.publisher());
            if (outbox.containsKey(key) || !seen.add(key)) {
                throw new IllegalStateException(
                        "Delivery " + e.eventId() + " for " + e.publisher() + " already exists.");
            }
        }
    }

    private void add(OutboxEntry entry) {
        outbox.put(
                new DeliveryKey(entry.eventId(), entry.publisher()),
                new MemoryDelivery(entry, ++written));
    }

    /** Every delivery in the outbox, in write order. */
    public List<MemoryDelivery> deliveries() {
        gate.lock();
        try {
            return List.copyOf(outbox.values());
        } finally {
            gate.unlock();
        }
    }

    /** The delivery of {@code eventId} to {@code publisher}, or null. */
    public @Nullable MemoryDelivery delivery(String eventId, String publisher) {
        gate.lock();
        try {
            return outbox.get(new DeliveryKey(eventId, publisher));
        } finally {
            gate.unlock();
        }
    }

    @Override
    public List<ClaimedDelivery> claimPending(
            String publisher, int limit, Instant now, Duration lease) {
        gate.lock();
        try {
            List<MemoryDelivery> due =
                    outbox.values().stream()
                            .filter(d -> d.entry.publisher().equals(publisher))
                            .filter(d -> isDue(d, now))
                            .sorted(
                                    Comparator.comparing((MemoryDelivery d) -> d.entry.createdAt())
                                            .thenComparingLong(d -> d.sequence))
                            .limit(limit)
                            .toList();
            String token = UUID.randomUUID().toString();
            List<ClaimedDelivery> claimed = new ArrayList<>(due.size());
            for (MemoryDelivery d : due) {
                d.attempts++;
                d.lockedUntil = now.plus(lease);
                d.lease = token;
                claimed.add(new ClaimedDelivery(withPayload(d), d.attempts, token));
            }
            return claimed;
        } finally {
            gate.unlock();
        }
    }

    private static boolean isDue(MemoryDelivery d, Instant now) {
        return "pending".equals(d.state)
                && !d.nextAttemptAt.isAfter(now)
                && !d.lockedUntil.isAfter(now);
    }

    private static OutboxEntry withPayload(MemoryDelivery d) {
        OutboxEntry e = d.entry;
        return new OutboxEntry(
                e.eventId(), e.publisher(), e.type(), e.reportId(), d.payload, e.createdAt());
    }

    /** Changes the delivery only while it is pending under {@code lease}, then unlocks it. */
    private boolean update(
            String eventId, String publisher, String lease, Consumer<MemoryDelivery> change) {
        gate.lock();
        try {
            MemoryDelivery d = outbox.get(new DeliveryKey(eventId, publisher));
            if (d == null || !"pending".equals(d.state) || !lease.equals(d.lease)) {
                return false;
            }
            change.accept(d);
            d.lockedUntil = Instant.EPOCH;
            d.lease = null;
            return true;
        } finally {
            gate.unlock();
        }
    }

    @Override
    public boolean markDelivered(String eventId, String publisher, String lease, Instant at) {
        return update(
                eventId,
                publisher,
                lease,
                d -> {
                    d.state = "delivered";
                    d.deliveredAt = at;
                    d.lastError = null;
                });
    }

    @Override
    public boolean markFailed(
            String eventId,
            String publisher,
            String lease,
            String lastError,
            Instant nextAttemptAt) {
        return update(
                eventId,
                publisher,
                lease,
                d -> {
                    d.nextAttemptAt = nextAttemptAt;
                    d.lastError = lastError;
                });
    }

    @Override
    public boolean markDead(
            String eventId, String publisher, String lease, String lastError, Instant at) {
        return update(
                eventId,
                publisher,
                lease,
                d -> {
                    d.state = "dead";
                    d.lastError = lastError;
                });
    }

    @Override
    public boolean release(String eventId, String publisher, String lease) {
        return update(eventId, publisher, lease, d -> d.attempts--);
    }

    @Override
    public int redrive(RedriveFilter filter, Instant now) {
        gate.lock();
        try {
            int count = 0;
            for (MemoryDelivery d : outbox.values()) {
                if ("dead".equals(d.state) && matches(filter, d.entry)) {
                    d.state = "pending";
                    d.attempts = 0;
                    d.nextAttemptAt = now;
                    d.lockedUntil = Instant.EPOCH;
                    count++;
                }
            }
            return count;
        } finally {
            gate.unlock();
        }
    }

    private static boolean matches(RedriveFilter filter, OutboxEntry e) {
        return (filter.publisher() == null || filter.publisher().equals(e.publisher()))
                && (filter.eventId() == null || filter.eventId().equals(e.eventId()));
    }

    @Override
    public int purgeDelivered(Instant before) {
        gate.lock();
        try {
            int count = outbox.size();
            outbox.values()
                    .removeIf(
                            d ->
                                    "delivered".equals(d.state)
                                            && d.deliveredAt != null
                                            && d.deliveredAt.isBefore(before));
            return count - outbox.size();
        } finally {
            gate.unlock();
        }
    }

    @Override
    public OutboxStats outboxStats(String publisher) {
        gate.lock();
        try {
            long pending = 0;
            long dead = 0;
            Instant oldest = null;
            for (MemoryDelivery d : outbox.values()) {
                if (!d.entry.publisher().equals(publisher)) {
                    continue;
                }
                if ("dead".equals(d.state)) {
                    dead++;
                } else if ("pending".equals(d.state)) {
                    pending++;
                    oldest = earliest(oldest, d.entry.createdAt());
                }
            }
            return new OutboxStats(pending, dead, oldest);
        } finally {
            gate.unlock();
        }
    }

    private static Instant earliest(@Nullable Instant a, Instant b) {
        return a == null || b.isBefore(a) ? b : a;
    }

    @Override
    public List<FeedbackReport> list(@Nullable String status, int limit) {
        Predicate<FeedbackReport> filter =
                status == null ? r -> true : r -> status.equals(r.status());
        return reports.values().stream()
                .filter(filter)
                .sorted((a, b) -> b.createdAt().compareTo(a.createdAt()))
                .limit(limit)
                .toList();
    }

    /**
     * By full id or a unique prefix, as {@link ReportRef#toIdPrefix} reads it; empty when none or
     * ambiguous.
     */
    @Override
    public Optional<FeedbackReport> find(String idOrPrefix) {
        String prefix = ReportRef.toIdPrefix(idOrPrefix);
        if (prefix == null) {
            return Optional.empty();
        }
        List<FeedbackReport> matches =
                reports.values().stream()
                        .filter(r -> r.id().toString().startsWith(prefix))
                        .limit(2)
                        .toList();
        return matches.size() == 1 ? Optional.of(matches.get(0)) : Optional.empty();
    }

    /**
     * Leaving the open statuses sets resolvedAt to now; returning to one clears it. Writes no
     * event: the store that {@code EventingStore.wrap} returns does.
     */
    @Override
    public boolean setStatus(
            UUID id,
            String status,
            @Nullable String resolution,
            @Nullable StatusChangeDetails details) {
        return setStatusWithEvents(id, status, resolution, change -> List.of());
    }

    private static FeedbackReport withStatus(
            FeedbackReport r, String status, @Nullable String resolution, Instant changedAt) {
        return new FeedbackReport(
                r.id(),
                r.category(),
                r.message(),
                r.contactEmail(),
                r.page(),
                r.reporterId(),
                r.userAgent(),
                r.files(),
                status,
                r.createdAt(),
                FeedbackStatus.isOpen(status) ? null : changedAt,
                resolution);
    }

    /**
     * Keeps the reports, removes the reporter id, reply email, user agent and file list; returns
     * the file keys.
     */
    @Override
    public AnonymizeResult anonymizeReporter(String reporterId) {
        List<String> fileKeys = new ArrayList<>();
        int count = 0;
        for (FeedbackReport r : List.copyOf(reports.values())) {
            if (!reporterId.equals(r.reporterId())) {
                continue;
            }
            r.files().forEach(f -> fileKeys.add(f.key()));
            anonymizeEvents(r.id());
            reports.put(
                    r.id(),
                    new FeedbackReport(
                            r.id(),
                            r.category(),
                            r.message(),
                            null,
                            r.page(),
                            null,
                            null,
                            List.of(),
                            r.status(),
                            r.createdAt(),
                            r.resolvedAt(),
                            r.resolution()));
            count++;
        }
        return new AnonymizeResult(count, fileKeys);
    }

    /** The report's events still in the outbox lose the reporter id, reply email and files. */
    private void anonymizeEvents(UUID reportId) {
        gate.lock();
        try {
            for (MemoryDelivery d : outbox.values()) {
                if (d.entry.reportId().equals(reportId)) {
                    d.payload = ReportEvents.anonymize(d.payload);
                }
            }
        } finally {
            gate.unlock();
        }
    }
}
