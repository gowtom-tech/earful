package dev.earful.testing;

import dev.earful.EventPublisher;
import dev.earful.OutboxEvent;
import java.util.Queue;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.atomic.AtomicBoolean;

/** Keeps every event it accepts; set {@link #down} to make it fail like an unreachable target. */
public final class RecordingPublisher implements EventPublisher {
    /** What it accepted, in order. */
    public final Queue<OutboxEvent> events = new ConcurrentLinkedQueue<>();

    /** While true, every publish throws. */
    public final AtomicBoolean down = new AtomicBoolean();

    private final String name;
    private final boolean includeContactEmail;

    /** A publisher named {@code name} whose events leave the reply email out. */
    public RecordingPublisher(String name) {
        this(name, false);
    }

    /**
     * A publisher named {@code name}, carrying the reply email when {@code includeContactEmail}.
     */
    public RecordingPublisher(String name, boolean includeContactEmail) {
        this.name = name;
        this.includeContactEmail = includeContactEmail;
    }

    @Override
    public String name() {
        return name;
    }

    @Override
    public boolean includeContactEmail() {
        return includeContactEmail;
    }

    @Override
    public void publish(OutboxEvent event) {
        if (down.get()) {
            throw new IllegalStateException(name + " is down");
        }
        events.add(event);
    }
}
