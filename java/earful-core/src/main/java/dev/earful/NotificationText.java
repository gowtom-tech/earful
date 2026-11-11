package dev.earful;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The text every notifier shows (docs/contract.md, "Notifications"). Shared so that every chat says
 * the same thing. Never contains the reply email.
 */
public final class NotificationText {
    private NotificationText() {}

    /**
     * One labelled fact.
     *
     * @param label e.g. "Page"
     * @param value e.g. "/checkout"
     */
    public record Field(String label, String value) {}

    /**
     * {@code {appName} feedback: {category}}, or {@code Feedback: {category}} without an app name.
     */
    public static String title(@Nullable String appName, String category) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** Page, Reporter (if any), Reply possible, Ref, Attachments (if any), in that order. */
    public static List<Field> fields(FeedbackNotification notification) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /**
     * Title, blank line, message, blank line, one "Label: value" line per field; no trailing
     * newline.
     */
    public static String render(FeedbackNotification notification) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** "2 pictures, 1 video"; null for no files. */
    public static @Nullable String describeFiles(int pictures, int videos) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /**
     * "1 file withheld (failed scan); 2 files withheld (could not be sanitized)"; null for none.
     */
    public static @Nullable String withheld(int failedScan, int notSanitized) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /**
     * The files note: {@code {n} could not be stored; shown here only} when storing failed (n =
     * pictures + videos), else the description of the files; then what was withheld; joined by ";
     * ". Null when there is nothing to say.
     */
    public static @Nullable String filesNote(
            int pictures, int videos, boolean storeFailed, int failedScan, int notSanitized) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
