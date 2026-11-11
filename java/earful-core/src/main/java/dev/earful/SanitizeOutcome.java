package dev.earful;

import org.jspecify.annotations.Nullable;

/**
 * What the structural sanitizer made of a file.
 *
 * @param bytes the sanitized file, or null when it was refused
 * @param error the message key it was refused with, or null when accepted
 * @param width the first declared width; 0 when none
 * @param height the first declared height; 0 when none
 * @param frames animation frames (1 for a still picture or a video)
 */
public record SanitizeOutcome(
        byte @Nullable [] bytes, @Nullable String error, int width, int height, int frames) {
    /** Whether the file was accepted. */
    public boolean isValid() {
        return bytes != null;
    }

    /** A refusal with the given message key. */
    public static SanitizeOutcome refused(String error) {
        return new SanitizeOutcome(null, error, 0, 0, 0);
    }
}
