package dev.earful;

import java.util.List;
import org.jspecify.annotations.Nullable;

/** The statuses a report can have. An open set: accept values you do not know. */
public final class FeedbackStatus {
    /** Not looked at yet. */
    public static final String NEW = "new";

    /** Someone (or an agent) is working on it. */
    public static final String IN_PROGRESS = "in_progress";

    /** Fixed or answered. */
    public static final String ADDRESSED = "addressed";

    /** Looked at and not acted on, with a reason. */
    public static final String DECLINED = "declined";

    /** Spam or noise. */
    public static final String DISMISSED = "dismissed";

    /** Every status this version knows. */
    public static final List<String> ALL =
            List.of(NEW, IN_PROGRESS, ADDRESSED, DECLINED, DISMISSED);

    private FeedbackStatus() {}

    /** Whether this version knows the status. */
    public static boolean isValid(@Nullable String status) {
        return status != null && ALL.contains(status);
    }

    /** Whether a report with this status still waits for a decision. */
    public static boolean isOpen(@Nullable String status) {
        return NEW.equals(status) || IN_PROGRESS.equals(status);
    }
}
