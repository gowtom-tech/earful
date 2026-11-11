package dev.earful;

import org.jspecify.annotations.Nullable;

/**
 * What the host knows about a submission that the request body must never decide.
 *
 * @param reporterId the host's user id, from its own session
 * @param reporterLabel how notifications name that user
 * @param userAgent the request's user agent, stored only if the host turns it on
 * @param remoteIp the client address, for a human-check verifier
 */
public record SubmissionContext(
        @Nullable String reporterId,
        @Nullable String reporterLabel,
        @Nullable String userAgent,
        @Nullable String remoteIp) {
    /** A submission nobody is signed in for. */
    public static final SubmissionContext ANONYMOUS = new SubmissionContext(null, null, null, null);
}
