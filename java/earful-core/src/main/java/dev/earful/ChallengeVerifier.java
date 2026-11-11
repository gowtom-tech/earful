package dev.earful;

import org.jspecify.annotations.Nullable;

/** Checks a human-check token (e.g. Cloudflare Turnstile). See docs/spam.md. */
@FunctionalInterface
public interface ChallengeVerifier {
    /** Whether the token is good. A throw counts as false. */
    boolean verify(String token, @Nullable String remoteIp) throws Exception;
}
