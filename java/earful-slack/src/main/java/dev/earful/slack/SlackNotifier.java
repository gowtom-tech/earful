package dev.earful.slack;

import dev.earful.FeedbackNotification;
import dev.earful.Notifier;
import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import org.jspecify.annotations.Nullable;

/**
 * Posts each report to a Slack channel through an incoming webhook. Files cannot be attached to a
 * webhook post; the message says how many were not shown. An unset webhook URL skips the post (and
 * logs that it did); a refused or failed post throws, and the service logs and counts it without
 * affecting the visitor, because the report is already stored. The webhook URL is the credential,
 * so it never appears in an exception or a log line; it is checked when the notifier is built.
 */
public final class SlackNotifier implements Notifier {
    private static final System.Logger LOG = System.getLogger(SlackNotifier.class.getName());
    private static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(10);

    private final HttpClient httpClient;
    private final @Nullable URI webhook;
    private final Duration timeout;

    private SlackNotifier(HttpClient httpClient, @Nullable URI webhook, Duration timeout) {
        this.httpClient = httpClient;
        this.webhook = webhook;
        this.timeout = timeout;
    }

    /**
     * Starts a notifier for a webhook URL.
     *
     * @param webhookUrl the incoming webhook URL; a secret, so keep it in configuration. Null or
     *     blank: every notification is skipped.
     */
    public static Builder builder(@Nullable String webhookUrl) {
        return new Builder(webhookUrl);
    }

    /** {@code slack}. */
    @Override
    public String name() {
        return "slack";
    }

    /**
     * Posts the message.
     *
     * @throws java.io.IOException when Slack refuses it or cannot be reached; the message names the
     *     status or the exception type, never the URL, and carries no cause
     * @throws InterruptedException when the thread is interrupted while waiting
     */
    // because: an exception's message can carry the URL, which is the credential, so none is kept.
    @SuppressWarnings("PMD.PreserveStackTrace")
    @Override
    public void send(FeedbackNotification notification) throws Exception {
        URI uri = webhook;
        if (uri == null) {
            LOG.log(
                    System.Logger.Level.INFO,
                    "Slack notification skipped (no webhook URL) for {0}",
                    notification.reportId());
            return;
        }
        HttpResponse<String> response;
        try {
            HttpRequest request =
                    HttpRequest.newBuilder()
                            .uri(uri)
                            .timeout(timeout)
                            .header("Content-Type", "application/json; charset=utf-8")
                            .POST(
                                    HttpRequest.BodyPublishers.ofString(
                                            SlackPayload.build(notification)))
                            .build();
            response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
        } catch (IOException | IllegalArgumentException e) {
            throw new IOException(
                    "Slack notification could not be sent (" + e.getClass().getSimpleName() + ")");
        }
        int status = response.statusCode();
        if (status < 200 || status >= 300) {
            throw new IOException("Slack refused the notification (" + status + ")");
        }
    }

    /** Settings of a {@link SlackNotifier}. */
    public static final class Builder {
        private final @Nullable String webhookUrl;
        private @Nullable HttpClient httpClient;
        private Duration timeout = DEFAULT_TIMEOUT;

        private Builder(@Nullable String webhookUrl) {
            this.webhookUrl = webhookUrl;
        }

        /** The HTTP client to post with. Default: a new {@link HttpClient}. */
        public Builder httpClient(HttpClient httpClient) {
            this.httpClient = httpClient;
            return this;
        }

        /** How long one post may take. Default 10 seconds. */
        public Builder timeout(Duration timeout) {
            if (timeout.toMillis() <= 0) {
                throw new IllegalArgumentException("timeout must be positive");
            }
            this.timeout = timeout;
            return this;
        }

        /**
         * The notifier.
         *
         * @throws IllegalArgumentException when the URL is set but is not an absolute http(s) URL
         *     with a host; the message never contains the URL
         */
        public SlackNotifier build() {
            return new SlackNotifier(
                    httpClient == null ? HttpClient.newHttpClient() : httpClient,
                    webhook(webhookUrl),
                    timeout);
        }

        /** The URL checked once, here: null when unset. */
        private static @Nullable URI webhook(@Nullable String url) {
            String trimmed = url == null ? "" : url.trim();
            if (trimmed.isEmpty()) {
                return null;
            }
            URI uri;
            try {
                uri = new URI(trimmed);
            } catch (URISyntaxException e) {
                uri = null;
            }
            String scheme = uri == null || uri.getScheme() == null ? "" : uri.getScheme();
            if (uri == null
                    || !("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme))
                    || uri.getHost() == null
                    || uri.getHost().isEmpty()) {
                throw new IllegalArgumentException(
                        "The Slack webhook URL must be an absolute https URL with a host (not shown"
                                + " here: it is a secret)");
            }
            return uri;
        }
    }
}
