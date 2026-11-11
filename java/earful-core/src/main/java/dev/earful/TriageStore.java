package dev.earful;

import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/** A store that can also list reports and record decisions (docs/triage.md). */
public interface TriageStore extends FeedbackStore {
    /**
     * Reports, newest first by {@code createdAt}.
     *
     * @param status only reports with this status, or all when null
     * @param limit at most this many
     */
    List<FeedbackReport> list(@Nullable String status, int limit);

    /**
     * By full id or a unique prefix (see {@link ReportRef#toIdPrefix}); empty when none or
     * ambiguous.
     */
    Optional<FeedbackReport> find(String idOrPrefix);

    /**
     * Records a decision. Leaving the open statuses sets {@code resolvedAt}; returning to one
     * clears it.
     *
     * @return false when there is no such report
     */
    boolean setStatus(
            UUID id,
            String status,
            @Nullable String resolution,
            @Nullable StatusChangeDetails details);

    /**
     * For account deletion: keeps the reports but removes the reporter id, reply email, user agent
     * and file list.
     */
    AnonymizeResult anonymizeReporter(String reporterId);
}
