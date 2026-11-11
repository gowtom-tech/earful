package dev.earful;

import java.util.function.Consumer;

/**
 * The default dispatcher: delivers notifications one at a time on a background virtual thread, in
 * order. When it holds {@code capacity} notifications, new ones are dropped and logged. Files count
 * against {@code fileBudgetBytes} while queued; a notification whose files would go over it is sent
 * as text alone (its files removed, its files note unchanged), and a delivered notification's bytes
 * are released.
 */
public final class NotificationQueue implements NotificationDispatcher, AutoCloseable {
    /** Capacity 200, file budget 48 MiB. */
    public NotificationQueue() {
        this(200, 48L * 1024 * 1024);
    }

    /** A queue with these bounds. */
    public NotificationQueue(int capacity, long fileBudgetBytes) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public void dispatch(
            FeedbackNotification notification, Consumer<FeedbackNotification> deliver) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** The bytes of files in notifications waiting to be delivered. */
    public long queuedFileBytes() {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /**
     * Waits until every queued notification has been delivered (or failed).
     *
     * @return false if they were not all done within the timeout
     */
    public boolean awaitIdle(java.time.Duration timeout) throws InterruptedException {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** Stops taking new notifications and waits up to 10 seconds for queued ones to go out. */
    @Override
    public void close() {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
