package dev.earful;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/** The validation rules of docs/contract.md ("The request", "Files"). */
public final class FeedbackValidator {
    /** The reply-address rule, the same regular expression in every implementation. */
    public static final Pattern EMAIL_PATTERN =
            Pattern.compile(
                    "^[^\\s@<>(),;:\"\\[\\]\\\\]+@[^\\s@<>(),;:\"\\[\\]\\\\]+\\.[^\\s@<>(),;:\"\\[\\]\\\\]+$");

    private FeedbackValidator() {}

    private static int indexOfAny(String s, char a, char b) {
        for (int i = 0; i < s.length(); i++) {
            if (s.charAt(i) == a || s.charAt(i) == b) {
                return i;
            }
        }
        return -1;
    }

    /**
     * The files' outcome: all accepted (sanitized) or none, with the errors by key.
     *
     * @param accepted the accepted files, empty when any was refused
     * @param errors {@code files} or {@code files[i]} to their messages, in order
     */
    public record FilesOutcome(List<AcceptedFile> accepted, Map<String, List<String>> errors) {
        /** Keeps the errors in order and unmodifiable. */
        public FilesOutcome {
            accepted = List.copyOf(accepted);
            errors = java.util.Collections.unmodifiableMap(new LinkedHashMap<>(errors));
        }
    }

    /**
     * Checks every file in the contract's order (empty, kind, videos allowed, size, one video, then
     * the structure) and the set (count first, total size only when no single file was refused).
     */
    public static FilesOutcome validateFiles(
            List<byte[]> files,
            FeedbackLimits limits,
            Map<String, String> messages,
            AttachmentOptions attachments) {
        Map<String, List<String>> errors = new LinkedHashMap<>();
        if (files.size() > limits.maxFiles()) {
            errors.put(
                    "files",
                    List.of(FeedbackMessages.say(MessageKeys.FILES_TOO_MANY, limits, messages)));
            return new FilesOutcome(List.of(), errors);
        }
        List<AcceptedFile> accepted = new ArrayList<>(files.size());
        int videos = 0;
        long total = 0;
        for (int index = 0; index < files.size(); index++) {
            byte[] bytes = files.get(index);
            String key = "files[" + index + "]";
            String problem = null;
            Optional<FileKind> sniffed =
                    bytes.length == 0 ? Optional.empty() : FileSniffer.sniff(bytes);
            if (bytes.length == 0) {
                problem = MessageKeys.FILE_EMPTY;
            } else if (sniffed.isEmpty()) {
                problem = MessageKeys.FILE_UNSUPPORTED;
            } else if (sniffed.get().isVideo()) {
                if (!attachments.allowVideo()) {
                    problem = MessageKeys.FILE_VIDEO_NOT_ALLOWED;
                } else if (bytes.length > limits.maxVideoBytes()) {
                    problem = MessageKeys.FILE_VIDEO_TOO_LARGE;
                } else if (++videos > 1) {
                    problem = MessageKeys.FILE_TOO_MANY_VIDEOS;
                }
            } else if (bytes.length > limits.maxImageBytes()) {
                problem = MessageKeys.FILE_IMAGE_TOO_LARGE;
            }
            if (problem != null) {
                errors.put(key, List.of(FeedbackMessages.say(problem, limits, messages)));
                continue;
            }
            FileKind kind = sniffed.get();
            // Cut what follows the file's end, strip metadata, check the declared size: before
            // anything decodes it.
            SanitizeOutcome structure =
                    StructuralSanitizer.sanitize(
                            kind,
                            bytes,
                            limits,
                            attachments.dangerouslySkipDimensionLimits(),
                            attachments.dangerouslyAllowMetadataTracks());
            byte[] sanitized = structure.bytes();
            if (structure.error() != null || sanitized == null) {
                String error =
                        structure.error() == null ? MessageKeys.FILE_MALFORMED : structure.error();
                errors.put(key, List.of(FeedbackMessages.say(error, limits, messages)));
                continue;
            }
            total += bytes.length;
            accepted.add(
                    new AcceptedFile(
                            index,
                            kind,
                            attachments.dangerouslyKeepOriginalFiles() ? bytes : sanitized));
        }
        if (errors.isEmpty() && total > limits.maxTotalFileBytes()) {
            errors.put(
                    "files",
                    List.of(
                            FeedbackMessages.say(
                                    MessageKeys.FILES_TOTAL_TOO_LARGE, limits, messages)));
        }
        return new FilesOutcome(errors.isEmpty() ? List.copyOf(accepted) : List.of(), errors);
    }

    /** The path without query or fragment, if it starts with "/" and not "//", cut to the limit. */
    public static @Nullable String normalisePage(@Nullable String value, int maxLength) {
        if (value == null) {
            return null;
        }
        String raw = value.strip();
        if (raw.isEmpty()) {
            return null;
        }
        int cut = indexOfAny(raw, '?', '#');
        String path = cut >= 0 ? raw.substring(0, cut) : raw;
        if (!path.startsWith("/") || path.startsWith("//")) {
            return null;
        }
        return path.length() > maxLength ? path.substring(0, maxLength) : path;
    }

    /** Trimmed and lower-cased if configured; anything else becomes the last category. */
    public static String normaliseCategory(@Nullable String value, List<String> categories) {
        String fallback = categories.isEmpty() ? "other" : categories.get(categories.size() - 1);
        String raw = value == null ? "" : value.strip().toLowerCase(Locale.ROOT);
        return !raw.isEmpty() && categories.contains(raw) ? raw : fallback;
    }

    /** Validates a whole report: file errors first, then message, then contactEmail. */
    public static ValidationOutcome validate(
            RawSubmission raw,
            FeedbackLimits limits,
            Map<String, String> messages,
            AttachmentOptions attachments) {
        // File errors first, then text: the same key order as every other implementation.
        FilesOutcome files = validateFiles(raw.files(), limits, messages, attachments);
        Map<String, List<String>> errors = new LinkedHashMap<>(files.errors());

        String message = raw.message() == null ? "" : raw.message().strip();
        if (message.isEmpty()) {
            errors.put(
                    "message",
                    List.of(FeedbackMessages.say(MessageKeys.MESSAGE_REQUIRED, limits, messages)));
        } else if (message.length() > limits.maxMessageLength()) {
            errors.put(
                    "message",
                    List.of(FeedbackMessages.say(MessageKeys.MESSAGE_TOO_LONG, limits, messages)));
        }

        String email =
                raw.contactEmail() == null || raw.contactEmail().isBlank()
                        ? null
                        : raw.contactEmail().strip();
        if (email != null
                && (email.length() > limits.maxEmailLength()
                        || !EMAIL_PATTERN.matcher(email).matches())) {
            errors.put(
                    "contactEmail",
                    List.of(
                            FeedbackMessages.say(
                                    MessageKeys.CONTACT_EMAIL_INVALID, limits, messages)));
        }

        if (!errors.isEmpty()) {
            return new ValidationOutcome(null, errors);
        }
        return new ValidationOutcome(
                new ValidSubmission(
                        normaliseCategory(raw.category(), limits.categories()),
                        message,
                        email,
                        normalisePage(raw.page(), limits.maxPageLength()),
                        files.accepted()),
                errors);
    }
}
