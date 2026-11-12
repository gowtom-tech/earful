package dev.earful.webhook;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.function.Function;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.jspecify.annotations.Nullable;

/**
 * Signs and verifies webhook requests per the Standard Webhooks specification
 * (https://www.standardwebhooks.com/): {@code webhook-signature} is {@code v1,} and the base64
 * HMAC-SHA256 of {@code {id}.{timestamp}.{body}}, keyed with the base64 secret after {@code
 * whsec_}.
 */
public final class StandardWebhooks {
    /** How far a timestamp may be from now, either way, unless the caller says otherwise. */
    public static final Duration DEFAULT_TOLERANCE = Duration.ofMinutes(5);

    private static final Pattern DIGITS = Pattern.compile("[0-9]+");

    private StandardWebhooks() {}

    /**
     * The {@code webhook-signature} value: {@code v1,<base64 HMAC-SHA256>}.
     *
     * @param secret base64, optionally prefixed with {@code whsec_}; it must decode to 24 to 64
     *     bytes
     * @param messageId the {@code webhook-id}
     * @param timestamp the {@code webhook-timestamp}, Unix seconds
     * @param body the exact body sent
     * @throws IllegalArgumentException when the secret is not base64 or not 24 to 64 bytes
     */
    public static String sign(String secret, String messageId, long timestamp, String body) {
        return "v1,"
                + Base64.getEncoder().encodeToString(hmac(key(secret), messageId, timestamp, body));
    }

    /**
     * Checks a request with {@link #DEFAULT_TOLERANCE}.
     *
     * @see #verify(String, Function, String, Instant, Duration)
     */
    public static void verify(
            String secret, Function<String, @Nullable String> header, String body, Instant now)
            throws WebhookVerificationException {
        verify(secret, header, body, now, DEFAULT_TOLERANCE);
    }

    /**
     * Checks a request: its three headers are there, its timestamp is a whole number of seconds
     * within {@code tolerance} of {@code now}, and one of the space-separated {@code v1,}
     * signatures matches (compared in constant time). Other versions and malformed signatures are
     * skipped, not errors.
     *
     * @param header the request header of that name, or null when missing
     * @param body the raw body as received
     * @throws WebhookVerificationException when any check fails
     * @throws IllegalArgumentException when the secret itself is bad (see {@link #sign})
     */
    public static void verify(
            String secret,
            Function<String, @Nullable String> header,
            String body,
            Instant now,
            Duration tolerance)
            throws WebhookVerificationException {
        String id = required(header, "webhook-id");
        long timestamp = timestamp(required(header, "webhook-timestamp"), now, tolerance);
        String signatures = required(header, "webhook-signature");
        byte[] expected = hmac(key(secret), id, timestamp, body);
        // Empty entries (several spaces) match nothing.
        for (String entry : signatures.split(" ", -1)) {
            if (matches(entry, expected)) {
                return;
            }
        }
        throw new WebhookVerificationException("No matching signature found");
    }

    private static String required(Function<String, @Nullable String> header, String name)
            throws WebhookVerificationException {
        String value = header.apply(name);
        if (value == null) {
            throw new WebhookVerificationException("Missing required header: " + name);
        }
        return value;
    }

    /** The timestamp, when it is whole seconds within {@code tolerance} of {@code now}. */
    private static long timestamp(String value, Instant now, Duration tolerance)
            throws WebhookVerificationException {
        if (!DIGITS.matcher(value).matches()) {
            throw new WebhookVerificationException("webhook-timestamp is not a valid integer");
        }
        // Eighteen digits always fit a long; more are outside any tolerance anyway.
        if (value.length() > 18) {
            throw new WebhookVerificationException(
                    "Webhook timestamp is outside the tolerance window");
        }
        long seconds = Long.parseLong(value);
        if (Math.abs(seconds - now.getEpochSecond()) > tolerance.toSeconds()) {
            throw new WebhookVerificationException(
                    "Webhook timestamp is outside the tolerance window");
        }
        return seconds;
    }

    /**
     * A {@code v1,<base64>} entry with the expected bytes; others, and bad base64, do not match.
     */
    private static boolean matches(String entry, byte[] expected) {
        if (!entry.startsWith("v1,")) {
            return false;
        }
        try {
            byte[] candidate = Base64.getDecoder().decode(entry.substring(3));
            return MessageDigest.isEqual(candidate, expected);
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    /** The key: the base64 after an optional {@code whsec_}, 24 to 64 bytes. */
    private static byte[] key(String secret) {
        String encoded = secret.startsWith("whsec_") ? secret.substring("whsec_".length()) : secret;
        byte[] key;
        try {
            key = Base64.getDecoder().decode(encoded);
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("The webhook secret is not valid base64.", e);
        }
        if (key.length < 24 || key.length > 64) {
            throw new IllegalArgumentException(
                    "The webhook secret must decode to between 24 and 64 bytes.");
        }
        return key;
    }

    private static byte[] hmac(byte[] key, String id, long timestamp, String body) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(
                    (id + "." + timestamp + "." + body).getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            // Every JDK has HmacSHA256, and any key length suits it.
            throw new IllegalStateException("HmacSHA256 is not available", e);
        }
    }
}
