package dev.earful.testing;

import dev.earful.AnonymizeResult;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.ReportRef;
import dev.earful.StatusChangeDetails;
import dev.earful.TriageStore;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Predicate;
import org.jspecify.annotations.Nullable;

/** Reports in memory. {@link #reports} is public so tests can look inside. */
public final class MemoryFeedbackStore implements TriageStore {
    /** Every stored report by id. */
    public final Map<UUID, FeedbackReport> reports = new ConcurrentHashMap<>();

    @Override
    public void save(FeedbackReport report) {
        // Like a database's primary key: a second report with the same id is refused, never merged.
        if (reports.putIfAbsent(report.id(), report) != null) {
            throw new IllegalStateException(
                    "A report with id " + report.id() + " is already stored.");
        }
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

    /** Leaving the open statuses sets resolvedAt to now; returning to one clears it. */
    @Override
    public boolean setStatus(
            UUID id,
            String status,
            @Nullable String resolution,
            @Nullable StatusChangeDetails details) {
        FeedbackReport updated =
                reports.computeIfPresent(
                        id,
                        (key, r) ->
                                new FeedbackReport(
                                        key,
                                        r.category(),
                                        r.message(),
                                        r.contactEmail(),
                                        r.page(),
                                        r.reporterId(),
                                        r.userAgent(),
                                        r.files(),
                                        status,
                                        r.createdAt(),
                                        FeedbackStatus.isOpen(status) ? null : Instant.now(),
                                        resolution));
        return updated != null;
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
}
