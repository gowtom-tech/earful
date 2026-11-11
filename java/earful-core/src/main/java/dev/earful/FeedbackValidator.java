package dev.earful;

import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/** The validation rules of docs/contract.md ("The request", "Files"). */
public final class FeedbackValidator {
    /** The reply-address rule, the same regular expression in every implementation. */
    public static final Pattern EMAIL_PATTERN =
            Pattern.compile(
                    "^[^\\s@<>(),;:\"\\[\\]\\\\]+@[^\\s@<>(),;:\"\\[\\]\\\\]+\\.[^\\s@<>(),;:\"\\[\\]\\\\]+$");

    private FeedbackValidator() {}

    /**
     * The files' outcome: all accepted (sanitized) or none, with the errors by key.
     *
     * @param accepted the accepted files, empty when any was refused
     * @param errors {@code files} or {@code files[i]} to their messages, in order
     */
    public record FilesOutcome(List<AcceptedFile> accepted, Map<String, List<String>> errors) {}

    /**
     * Checks every file in the contract's order (empty, kind, videos allowed, size, one video, then
     * the structure) and the set (count first, total size only when no single file was refused).
     */
    public static FilesOutcome validateFiles(
            List<byte[]> files,
            FeedbackLimits limits,
            Map<String, String> messages,
            AttachmentOptions attachments) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** The path without query or fragment, if it starts with "/" and not "//", cut to the limit. */
    public static @Nullable String normalisePage(@Nullable String value, int maxLength) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** Trimmed and lower-cased if configured; anything else becomes the last category. */
    public static String normaliseCategory(@Nullable String value, List<String> categories) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** Validates a whole report: file errors first, then message, then contactEmail. */
    public static ValidationOutcome validate(
            RawSubmission raw,
            FeedbackLimits limits,
            Map<String, String> messages,
            AttachmentOptions attachments) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
