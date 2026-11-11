package dev.earful;

import java.util.ArrayList;
import java.util.List;
import java.util.StringJoiner;
import org.jspecify.annotations.Nullable;

/**
 * The text every notifier shows (docs/contract.md, "Notifications"). Shared so that every chat says
 * the same thing. Never contains the reply email.
 */
public final class NotificationText {
    private NotificationText() {}

    private static String files(int n) {
        return n == 1 ? "1 file" : n + " files";
    }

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
        return (appName == null || appName.isEmpty() ? "Feedback" : appName + " feedback")
                + ": "
                + category;
    }

    /** Page, Reporter (if any), Reply possible, Ref, Attachments (if any), in that order. */
    public static List<Field> fields(FeedbackNotification notification) {
        List<Field> fields = new ArrayList<>(5);
        fields.add(new Field("Page", notification.page() == null ? "-" : notification.page()));
        String reporter = notification.reporterLabel();
        if (reporter != null && !reporter.isEmpty()) {
            fields.add(new Field("Reporter", reporter));
        }
        fields.add(
                new Field(
                        "Reply possible",
                        notification.replyPossible() ? "yes, email stored" : "no email given"));
        fields.add(new Field("Ref", notification.shortRef()));
        String note = notification.filesNote();
        if (note != null && !note.isEmpty()) {
            fields.add(new Field("Attachments", note));
        }
        return List.copyOf(fields);
    }

    /**
     * Title, blank line, message, blank line, one "Label: value" line per field; no trailing
     * newline.
     */
    public static String render(FeedbackNotification notification) {
        StringJoiner lines = new StringJoiner("\n");
        for (Field field : fields(notification)) {
            lines.add(field.label() + ": " + field.value());
        }
        return notification.title() + "\n\n" + notification.message() + "\n\n" + lines;
    }

    /** "2 pictures, 1 video"; null for no files. */
    public static @Nullable String describeFiles(int pictures, int videos) {
        List<String> parts = new ArrayList<>(2);
        if (pictures > 0) {
            parts.add(pictures == 1 ? "1 picture" : pictures + " pictures");
        }
        if (videos > 0) {
            parts.add(videos == 1 ? "1 video" : videos + " videos");
        }
        return parts.isEmpty() ? null : String.join(", ", parts);
    }

    /**
     * "1 file withheld (failed scan); 2 files withheld (could not be sanitized)"; null for none.
     */
    public static @Nullable String withheld(int failedScan, int notSanitized) {
        List<String> parts = new ArrayList<>(2);
        if (failedScan > 0) {
            parts.add(files(failedScan) + " withheld (failed scan)");
        }
        if (notSanitized > 0) {
            parts.add(files(notSanitized) + " withheld (could not be sanitized)");
        }
        return parts.isEmpty() ? null : String.join("; ", parts);
    }

    /**
     * The files note: {@code {n} could not be stored; shown here only} when storing failed (n =
     * pictures + videos), else the description of the files; then what was withheld; joined by ";
     * ". Null when there is nothing to say.
     */
    public static @Nullable String filesNote(
            int pictures, int videos, boolean storeFailed, int failedScan, int notSanitized) {
        int count = pictures + videos;
        List<String> parts = new ArrayList<>(2);
        String first =
                storeFailed && count > 0
                        ? count + " could not be stored; shown here only"
                        : describeFiles(pictures, videos);
        if (first != null) {
            parts.add(first);
        }
        String held = withheld(failedScan, notSanitized);
        if (held != null) {
            parts.add(held);
        }
        return parts.isEmpty() ? null : String.join("; ", parts);
    }
}
