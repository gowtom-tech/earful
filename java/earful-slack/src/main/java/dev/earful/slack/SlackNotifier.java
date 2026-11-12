package dev.earful.slack;

import dev.earful.FeedbackNotification;
import dev.earful.Notifier;
import java.io.IOException;
import java.net.URI;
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
 * so it never appears in an exception or a log line.
 */
public final class SlackNotifier implements Notifier {
    private static final System.Logger LOG = System.getLogger(SlackNotifier.class.getName());
    private static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(10);

    private final HttpClient httpClient;
    private final @Nullable String webhookUrl;
    private final Duration timeout;

    private SlackNotifier(HttpClient httpClient, @Nullable String webhookUrl, Duration timeout) {
        this.httpClient = httpClient;
        this.webhookUrl = webhookUrl;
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
        String url = webhookUrl == null ? null : webhookUrl.trim();
        if (url == null || url.isEmpty()) {
            LOG.log(
                    System.Logger.Level.INFO,
                    "Slack notification skipped (no webhook URL) for {0}",
                    notification.reportId());
            return;
        }

        URI uri;
        try {
            uri = URI.create(url);
        } catch (IllegalArgumentException e) {
            throw new IOException(
                    "Slack notification could not be sent (the webhook URL is malformed)");
        }
        String body = SlackPayload.build(notification);
        HttpRequest request =
                HttpRequest.newBuilder()
                        .uri(uri)
                        .timeout(timeout)
                        .header("Content-Type", "application/json; charset=utf-8")
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build();

        HttpResponse<String> response;
        try {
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

        /** The notifier. */
        public SlackNotifier build() {
            return new SlackNotifier(
                    httpClient == null ? HttpClient.newHttpClient() : httpClient,
                    webhookUrl,
                    timeout);
        }
    }
}
