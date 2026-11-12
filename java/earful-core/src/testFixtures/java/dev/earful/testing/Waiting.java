package dev.earful.testing;

import java.time.Duration;
import java.util.function.BooleanSupplier;

/** Waits for a condition other threads bring about, without sleeping. */
public final class Waiting {
    private Waiting() {}

    /**
     * Returns once {@code done} holds; fails the test when it does not within {@code limit}.
     *
     * @throws AssertionError when it is not done in time
     */
    public static void until(BooleanSupplier done, Duration limit) {
        long deadline = System.nanoTime() + limit.toNanos();
        while (!done.getAsBoolean()) {
            if (System.nanoTime() > deadline) {
                throw new AssertionError("not done within " + limit);
            }
            Thread.onSpinWait();
        }
    }
}
