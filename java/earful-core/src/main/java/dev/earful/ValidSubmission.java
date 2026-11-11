package dev.earful;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A report that passed validation, normalised.
 *
 * @param category one of the configured categories
 * @param message trimmed, not empty
 * @param contactEmail trimmed, or null when none was given
 * @param page the path without query or fragment, or null
 * @param files the accepted files, sanitized
 */
public record ValidSubmission(
        String category,
        String message,
        @Nullable String contactEmail,
        @Nullable String page,
        List<AcceptedFile> files) {
    /** Copies the file list. */
    public ValidSubmission {
        files = List.copyOf(files);
    }
}
