package dev.earful;

/** Tells people about a new report: Discord, Slack, email. */
public interface Notifier {
    /** A short name for logs and telemetry, e.g. {@code discord}. */
    String name();

    /**
     * Sends one notification. May throw: a failing notifier is logged and counted, and never
     * changes the response or the other notifiers.
     */
    void send(FeedbackNotification notification) throws Exception;
}
