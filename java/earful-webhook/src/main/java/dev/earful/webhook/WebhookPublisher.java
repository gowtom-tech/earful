package dev.earful.webhook;

import dev.earful.EventPublisher;
import dev.earful.OutboxEvent;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import org.jspecify.annotations.Nullable;

/**
 * Publishes report events as signed Standard Webhooks: a POST of the event's exact bytes, {@code
 * content-type: application/cloudevents+json; charset=utf-8}, with {@code webhook-id} (the event
 * id), {@code webhook-timestamp} (Unix seconds when sent) and {@code webhook-signature}. Any 2xx is
 * delivered; anything else, a redirect included, or the timeout (10 s by default) throws, so the
 * relay retries it (docs/events.md#webhooks).
 */
public final class WebhookPublisher implements EventPublisher {
    /** The default time limit of one request. */
    public static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(10);

    private final URI url;
    private final String secret;
    private final String name;
    private final boolean includeContactEmail;
    private final Duration timeout;
    private final HttpClient httpClient;
    private final Clock clock;

    private WebhookPublisher(Builder b, HttpClient httpClient) {
        this.url = b.url;
        this.secret = b.secret;
        this.name = b.name;
        this.includeContactEmail = b.includeContactEmail;
        this.timeout = b.timeout;
        this.httpClient = httpClient;
        this.clock = b.clock;
    }

    /**
     * A builder for a publisher posting to {@code url}, signing with {@code secret}.
     *
     * @param url absolute http or https, without credentials (the receiver checks the signature)
     * @param secret base64, optionally prefixed with {@code whsec_}, decoding to 24 to 64 bytes
     */
    public static Builder builder(URI url, String secret) {
        return new Builder(url, secret);
    }

    @Override
    public String name() {
        return name;
    }

    @Override
    public boolean includeContactEmail() {
        return includeContactEmail;
    }

    /**
     * Posts the event.
     *
     * @throws IOException for a status outside 2xx ({@code Request failed with status code 500.}),
     *     a timeout ({@link java.net.http.HttpTimeoutException}) or a network failure
     * @throws InterruptedException when interrupted (the relay's publish timeout)
     */
    @Override
    public void publish(OutboxEvent event) throws IOException, InterruptedException {
        long timestamp = clock.instant().getEpochSecond();
        HttpRequest request =
                HttpRequest.newBuilder(url)
                        .timeout(timeout)
                        .header("Content-Type", "application/cloudevents+json; charset=utf-8")
                        .header("webhook-id", event.id())
                        .header("webhook-timestamp", Long.toString(timestamp))
                        .header(
                                "webhook-signature",
                                StandardWebhooks.sign(secret, event.id(), timestamp, event.json()))
                        .POST(
                                HttpRequest.BodyPublishers.ofString(
                                        event.json(), StandardCharsets.UTF_8))
                        .build();
        // The body is not needed: only the status decides.
        int status = httpClient.send(request, HttpResponse.BodyHandlers.discarding()).statusCode();
        // 2xx only: a redirect is not a delivery.
        if (status < 200 || status > 299) {
            throw new IOException("Request failed with status code " + status + ".");
        }
    }

    /** Builds a {@link WebhookPublisher}. */
    public static final class Builder {
        private final URI url;
        private final String secret;
        private String name = "webhook";
        private boolean includeContactEmail;
        private Duration timeout = DEFAULT_TIMEOUT;
        private @Nullable HttpClient httpClient;
        private Clock clock = Clock.systemUTC();

        Builder(URI url, String secret) {
            this.url = url;
            this.secret = secret;
        }

        /** The publisher's name in the outbox; {@code webhook} by default. Keep it stable. */
        public Builder name(String name) {
            this.name = name;
            return this;
        }

        /** Carry the reply email in this publisher's events; off by default (docs/privacy.md). */
        public Builder includeContactEmail(boolean includeContactEmail) {
            this.includeContactEmail = includeContactEmail;
            return this;
        }

        /** How long one request may take; 10 s by default. */
        public Builder timeout(Duration timeout) {
            this.timeout = timeout;
            return this;
        }

        /**
         * The client to post with. Default: a new one that never follows redirects. One given here
         * must not follow them either: a redirect is not a delivery.
         */
        public Builder httpClient(HttpClient httpClient) {
            this.httpClient = httpClient;
            return this;
        }

        /** The clock for {@code webhook-timestamp}. */
        public Builder clock(Clock clock) {
            this.clock = clock;
            return this;
        }

        /**
         * The publisher.
         *
         * @throws IllegalArgumentException for a URL that is not absolute http(s) or carries
         *     credentials (the message never repeats them), a non-positive timeout, or a bad secret
         */
        public WebhookPublisher build() {
            if (!url.isAbsolute()
                    || !("http".equals(url.getScheme()) || "https".equals(url.getScheme()))) {
                throw new IllegalArgumentException(
                        "The webhook URL must be absolute http or https.");
            }
            // The message does not repeat them.
            if (url.getRawUserInfo() != null) {
                throw new IllegalArgumentException(
                        "The webhook URL must not contain credentials; the receiver checks the signature instead.");
            }
            if (timeout.isNegative() || timeout.isZero()) {
                throw new IllegalArgumentException("The webhook timeout must be positive.");
            }
            // Checks the secret by signing a dummy message.
            StandardWebhooks.sign(secret, "validate", 0, "validate");
            HttpClient given = httpClient;
            return new WebhookPublisher(
                    this,
                    given != null
                            ? given
                            : HttpClient.newBuilder()
                                    .followRedirects(HttpClient.Redirect.NEVER)
                                    .build());
        }
    }
}
