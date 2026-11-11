package dev.earful;

import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * What every notifier is given about a report (docs/contract.md, "Notifications"). Never the reply
 * email.
 *
 * @param reportId the report's id
 * @param title {@code {appName} feedback: {category}}, or {@code Feedback: {category}}
 * @param category the report's category
 * @param message the visitor's text
 * @param page the page, if any
 * @param replyPossible whether a reply email was stored
 * @param reporterLabel the host's label for its signed-in user, if any
 * @param createdAt when the report was accepted
 * @param files the files that passed every check
 * @param filesNote what the files are, or why some are missing; null when there is nothing to say
 */
public record FeedbackNotification(
        UUID reportId,
        String title,
        String category,
        String message,
        @Nullable String page,
        boolean replyPossible,
        @Nullable String reporterLabel,
        Instant createdAt,
        List<NotificationFile> files,
        @Nullable String filesNote) {

    /** Copies the file list. */
    public FeedbackNotification {
        files = List.copyOf(files);
    }

    /** The first 8 hex digits of the report id. */
    public String shortRef() {
        return reportId.toString().substring(0, 8);
    }
}
