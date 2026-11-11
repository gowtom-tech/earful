package dev.earful;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A report as the request carried it, before validation.
 *
 * @param category the {@code category} field
 * @param message the {@code message} field
 * @param contactEmail the {@code contactEmail} field
 * @param page the {@code page} field
 * @param files the {@code files} parts, in order; their declared types and names are never read
 * @param website the honeypot field: not empty means a bot
 * @param challengeToken the human-check token, if the host checks one
 */
public record RawSubmission(
        @Nullable String category,
        @Nullable String message,
        @Nullable String contactEmail,
        @Nullable String page,
        List<byte[]> files,
        @Nullable String website,
        @Nullable String challengeToken) {
    /** Copies the file list. */
    public RawSubmission {
        files = List.copyOf(files);
    }
}
