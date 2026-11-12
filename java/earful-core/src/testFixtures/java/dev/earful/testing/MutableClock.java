package dev.earful.testing;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.concurrent.atomic.AtomicReference;

/** A clock that tests move by hand; safe to read and advance from several threads. */
public final class MutableClock extends Clock {
    private final AtomicReference<Instant> now;

    /** A clock reading {@code start} until advanced. */
    public MutableClock(Instant start) {
        this.now = new AtomicReference<>(start);
    }

    /** Moves the clock forward. */
    public void advance(Duration by) {
        now.updateAndGet(t -> t.plus(by));
    }

    /**
     * A relay's wait in tests ({@code EventRelay.Sleeper}): time passes at once, and the loop gives
     * its carrier thread to the others instead of sleeping.
     */
    @SuppressWarnings(
            "ThreadPriorityCheck") // because: a virtual thread that never blocks would hold its
    // carrier; yield is how it lets the other loops and publishes
    // run
    public void sleep(Duration duration) {
        advance(duration);
        Thread.yield();
    }

    @Override
    public Instant instant() {
        return now.get();
    }

    @Override
    public ZoneId getZone() {
        return ZoneOffset.UTC;
    }

    @Override
    public Clock withZone(ZoneId zone) {
        return this;
    }
}
