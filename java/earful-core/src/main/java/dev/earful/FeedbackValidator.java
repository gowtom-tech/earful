package dev.earful;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/** The validation rules of docs/contract.md ("The request", "Files"). */
public final class FeedbackValidator {
    /**
     * One part of an address: no control character, space, invisible format character or separator.
     * Together, exactly the regular expression of docs/contract.md.
     */
    private static final String ADDRESS_PART =
            "[^\\u0000-\\u0020\\u007F-\\u00A0\\u1680\\u2000-\\u200F\\u2028-\\u202F\\u205F-\\u206F\\u3000\\uFEFF@<>(),;:\"\\[\\]\\\\]+";

    /** The reply-address rule, the same regular expression in every implementation. */
    public static final Pattern EMAIL_PATTERN =
            Pattern.compile("^" + ADDRESS_PART + "@" + ADDRESS_PART + "\\." + ADDRESS_PART + "$");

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
            Checked checked = checkFile(index, bytes, videos, limits, attachments);
            if (checked.video()) {
                videos++;
            }
            if (checked.file() != null) {
                total += bytes.length;
                accepted.add(checked.file());
            } else if (checked.problem() != null) {
                errors.put(
                        "files[" + index + "]",
                        List.of(FeedbackMessages.say(checked.problem(), limits, messages)));
            }
        }
        if (errors.isEmpty() && total > limits.maxTotalFileBytes()) {
            errors.put(
                    "files",
                    List.of(
                            FeedbackMessages.say(
                                    MessageKeys.FILES_TOTAL_TOO_LARGE, limits, messages)));
        }
        return new FilesOutcome(errors.isEmpty() ? accepted : List.of(), errors);
    }

    /**
     * One file's outcome.
     *
     * @param file the accepted file, or null
     * @param problem the message key it was refused with, or null
     * @param video whether it counts towards the one video a report may carry
     */
    private record Checked(@Nullable AcceptedFile file, @Nullable String problem, boolean video) {}

    /** Kind, then the checks before the structure, then the structural sanitizer. */
    private static Checked checkFile(
            int index,
            byte[] bytes,
            int videosSoFar,
            FeedbackLimits limits,
            AttachmentOptions attachments) {
        FileKind kind = bytes.length == 0 ? null : FileSniffer.sniff(bytes).orElse(null);
        if (kind == null) {
            return new Checked(
                    null,
                    bytes.length == 0 ? MessageKeys.FILE_EMPTY : MessageKeys.FILE_UNSUPPORTED,
                    false);
        }
        String problem = precheck(bytes, kind, limits, attachments, videosSoFar);
        if (problem != null) {
            return new Checked(null, problem, false);
        }
        // Cut what follows the file's end, strip metadata, check the declared size: before anything
        // decodes it.
        SanitizeOutcome structure =
                StructuralSanitizer.sanitize(
                        kind,
                        bytes,
                        limits,
                        attachments.dangerouslySkipDimensionLimits(),
                        attachments.dangerouslyAllowMetadataTracks());
        byte[] sanitized = structure.bytes();
        if (sanitized == null) {
            String refused = structure.error();
            return new Checked(
                    null, refused == null ? MessageKeys.FILE_MALFORMED : refused, kind.isVideo());
        }
        byte[] kept = attachments.dangerouslyKeepOriginalFiles() ? bytes : sanitized;
        return new Checked(new AcceptedFile(index, kind, kept), null, kind.isVideo());
    }

    /**
     * The checks after the kind and before the structure, in the contract's order: videos allowed,
     * size, one video. Null when the file may go on to the sanitizer.
     */
    private static @Nullable String precheck(
            byte[] bytes,
            FileKind kind,
            FeedbackLimits limits,
            AttachmentOptions attachments,
            int videosSoFar) {
        if (!kind.isVideo()) {
            return bytes.length > limits.maxImageBytes() ? MessageKeys.FILE_IMAGE_TOO_LARGE : null;
        }
        if (!attachments.allowVideo()) {
            return MessageKeys.FILE_VIDEO_NOT_ALLOWED;
        }
        if (bytes.length > limits.maxVideoBytes()) {
            return MessageKeys.FILE_VIDEO_TOO_LARGE;
        }
        return videosSoFar > 0 ? MessageKeys.FILE_TOO_MANY_VIDEOS : null;
    }

    /** The path without query or fragment, if it starts with "/" and not "//", cut to the limit. */
    public static @Nullable String normalisePage(@Nullable String value, int maxLength) {
        if (value == null) {
            return null;
        }
        String raw = VisitorText.trimSpace(value);
        if (raw.isEmpty()) {
            return null;
        }
        int cut = indexOfAny(raw, '?', '#');
        String path = cut >= 0 ? raw.substring(0, cut) : raw;
        if (VisitorText.hasRefusedPageCharacter(path)
                || !path.startsWith("/")
                || path.startsWith("//")) {
            return null;
        }
        if (path.length() <= maxLength) {
            return path;
        }
        // Never between the two halves of a surrogate pair.
        int end = Character.isHighSurrogate(path.charAt(maxLength - 1)) ? maxLength - 1 : maxLength;
        return path.substring(0, end);
    }

    /** Trimmed and lower-cased if configured; anything else becomes the last category. */
    public static String normaliseCategory(@Nullable String value, List<String> categories) {
        String fallback = categories.isEmpty() ? "other" : categories.get(categories.size() - 1);
        String raw = value == null ? "" : VisitorText.trimSpace(value).toLowerCase(Locale.ROOT);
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

        String message =
                raw.message() == null
                        ? ""
                        : VisitorText.trimSpace(VisitorText.stripControls(raw.message()));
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
                raw.contactEmail() == null || VisitorText.isBlank(raw.contactEmail())
                        ? null
                        : VisitorText.trimSpace(raw.contactEmail());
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
