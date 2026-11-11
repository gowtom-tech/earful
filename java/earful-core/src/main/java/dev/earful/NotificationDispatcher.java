package dev.earful;

import java.util.function.Consumer;

/**
 * Decides when notifications are delivered: in the background (the default), or before answering.
 */
@FunctionalInterface
public interface NotificationDispatcher {
    /**
     * Arranges for {@code deliver} to run with the notification. Must not throw for a full queue:
     * drop and log instead.
     */
    void dispatch(FeedbackNotification notification, Consumer<FeedbackNotification> deliver);

    /** Delivers before returning. */
    NotificationDispatcher INLINE = (notification, deliver) -> deliver.accept(notification);
}
