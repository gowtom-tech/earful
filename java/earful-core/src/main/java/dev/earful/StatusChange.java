package dev.earful;

import java.time.Instant;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * A status change, as the store saw it when it made it. Statuses are an open set, so consumers must
 * accept values they do not know.
 *
 * @param reportId the report
 * @param previousStatus before the change
 * @param status after the change
 * @param resolution the triage note after the change
 * @param changedAt when
 * @param sequence 1 for the report's first status change, 2 for the next, ...
 * @param details who made it, why, and links, when given
 */
public record StatusChange(
        UUID reportId,
        String previousStatus,
        String status,
        @Nullable String resolution,
        Instant changedAt,
        int sequence,
        @Nullable StatusChangeDetails details) {}
