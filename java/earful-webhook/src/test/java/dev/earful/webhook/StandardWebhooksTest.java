package dev.earful.webhook;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import java.time.Instant;
import java.util.Map;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** Ported from .NET's StandardWebhooksTests (WebhookTests.cs). */
class StandardWebhooksTest {
    // The test vector the Standard Webhooks reference libraries use.
    static final String SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    private static final String ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
    private static final long TIMESTAMP = 1614265330;
    private static final String BODY = "{\"test\": 2432232314}";
    private static final String SIGNATURE = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";
    private static final Instant NOW = Instant.ofEpochSecond(TIMESTAMP);

    private static Function<String, @Nullable String> headers(
            @Nullable String id, @Nullable String timestamp, @Nullable String signature) {
        java.util.Map<String, @Nullable String> map = new java.util.HashMap<>();
        map.put("webhook-id", id);
        map.put("webhook-timestamp", timestamp);
        map.put("webhook-signature", signature);
        return map::get;
    }

    private static Function<String, @Nullable String> headers() {
        return headers(ID, "1614265330", SIGNATURE);
    }

    @Test
    void signs_the_spec_test_vector() {
        assertThat(StandardWebhooks.sign(SECRET, ID, TIMESTAMP, BODY)).isEqualTo(SIGNATURE);
    }

    @Test
    void signs_with_or_without_the_whsec_prefix() {
        assertThat(StandardWebhooks.sign(SECRET.substring("whsec_".length()), ID, TIMESTAMP, BODY))
                .isEqualTo(SIGNATURE);
    }

    @Test
    void verifies_the_spec_test_vector() {
        assertThatCode(() -> StandardWebhooks.verify(SECRET, headers(), BODY, NOW))
                .doesNotThrowAnyException();
    }

    @Test
    void accepts_any_one_valid_signature_among_several() {
        Function<String, @Nullable String> several =
                headers(ID, "1614265330", "v1,Zm9v " + SIGNATURE + " v2,bar");
        assertThatCode(() -> StandardWebhooks.verify(SECRET, several, BODY, NOW))
                .doesNotThrowAnyException();
    }

    private record Case(Function<String, @Nullable String> headers, String body, Instant now) {}

    private static final Map<String, Case> REFUSED =
            Map.of(
                    "tampered body", new Case(headers(), "{\"test\": 2432232315}", NOW),
                    "wrong signature",
                            new Case(headers(ID, "1614265330", "v1,Zm9vYmFy"), BODY, NOW),
                    "missing id", new Case(headers(null, "1614265330", SIGNATURE), BODY, NOW),
                    "missing timestamp", new Case(headers(ID, null, SIGNATURE), BODY, NOW),
                    "missing signature", new Case(headers(ID, "1614265330", null), BODY, NOW),
                    "too old", new Case(headers(), BODY, NOW.plus(Duration.ofMinutes(6))),
                    "too new", new Case(headers(), BODY, NOW.minus(Duration.ofMinutes(6))),
                    "not a number", new Case(headers(ID, "soon", SIGNATURE), BODY, NOW),
                    "past year 9999", new Case(headers(ID, "253402300800", SIGNATURE), BODY, NOW),
                    "past a long",
                            new Case(headers(ID, "99999999999999999999", SIGNATURE), BODY, NOW));

    @ParameterizedTest
    @ValueSource(
            strings = {
                "tampered body",
                "wrong signature",
                "missing id",
                "missing timestamp",
                "missing signature",
                "too old",
                "too new",
                "not a number",
                "past year 9999",
                "past a long"
            })
    void refuses(String what) {
        Case c = REFUSED.get(what);
        assertThatThrownBy(() -> StandardWebhooks.verify(SECRET, c.headers(), c.body(), c.now()))
                .isInstanceOf(WebhookVerificationException.class);
    }

    @Test
    void takes_a_custom_tolerance() {
        assertThatCode(
                        () ->
                                StandardWebhooks.verify(
                                        SECRET,
                                        headers(),
                                        BODY,
                                        NOW.plus(Duration.ofMinutes(9)),
                                        Duration.ofMinutes(10)))
                .doesNotThrowAnyException();
    }

    @ParameterizedTest
    @ValueSource(strings = {"whsec_not base64!", "whsec_c2hvcnQ=", ""})
    void refuses_a_bad_secret(String secret) {
        assertThatThrownBy(() -> StandardWebhooks.sign(secret, ID, TIMESTAMP, BODY))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
