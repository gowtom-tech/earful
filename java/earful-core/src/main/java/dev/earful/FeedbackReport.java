package dev.earful;

import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * A stored report.
 *
 * @param id a random UUID the server chose
 * @param category one of the configured categories
 * @param message the visitor's text, trimmed
 * @param contactEmail the reply address, if given; never passed to a notifier
 * @param page the path the visitor was on, if valid
 * @param reporterId the host's own user id, from its session
 * @param userAgent the browser's user agent, only if the host turns it on
 * @param files the stored files
 * @param status see {@link FeedbackStatus}
 * @param createdAt when it was accepted
 * @param resolvedAt when it last left the open statuses
 * @param resolution what was done, in a few words
 */
public record FeedbackReport(
        UUID id,
        String category,
        String message,
        @Nullable String contactEmail,
        @Nullable String page,
        @Nullable String reporterId,
        @Nullable String userAgent,
        List<StoredFile> files,
        String status,
        Instant createdAt,
        @Nullable Instant resolvedAt,
        @Nullable String resolution) {

    /** Copies the file list, so a report never changes after it is made. */
    public FeedbackReport {
        files = List.copyOf(files);
    }

    /** The first 8 hex digits of the id, which notifications show and people quote. */
    public String shortRef() {
        return id.toString().substring(0, 8);
    }
}
