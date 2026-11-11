package dev.earful.testing;

import dev.earful.FeedbackNotification;
import dev.earful.Notifier;
import java.util.Queue;
import java.util.concurrent.ConcurrentLinkedQueue;

/** Keeps every notification it is sent. */
public final class RecordingNotifier implements Notifier {
    /** What it was sent, in order. */
    public final Queue<FeedbackNotification> notifications = new ConcurrentLinkedQueue<>();

    @Override
    public String name() {
        return "recording";
    }

    @Override
    public void send(FeedbackNotification notification) {
        notifications.add(notification);
    }
}
