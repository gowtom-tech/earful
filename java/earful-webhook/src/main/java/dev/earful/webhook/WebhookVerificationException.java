package dev.earful.webhook;

import java.io.Serial;

/** A webhook request whose headers, timestamp or signature do not check out. */
public final class WebhookVerificationException extends Exception {
    @Serial private static final long serialVersionUID = 1L;

    /** With what failed, e.g. {@code Missing required header: webhook-id}. */
    public WebhookVerificationException(String message) {
        super(message);
    }
}
