package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MemoryFileStore;
import dev.earful.testing.RecordingNotifier;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

/**
 * A notifier that hangs and ignores the interrupt keeps the notification (and its files) in memory
 * after its timeout. While it is stuck, it is skipped, so it holds one notification, not one per
 * report (review L4); the other notifiers are unaffected.
 */
class StuckNotifierTest {
    /** Hangs on every send until released, ignoring interrupts, like a blocking SMTP client. */
    private static final class StuckNotifier implements Notifier {
        final CountDownLatch release = new CountDownLatch(1);
        final AtomicInteger sends = new AtomicInteger();

        @Override
        public String name() {
            return "stuck";
        }

        @Override
        public void send(FeedbackNotification notification) {
            sends.incrementAndGet();
            boolean released = false;
            while (!released) {
                try {
                    release.await();
                    released = true;
                } catch (InterruptedException e) {
                    // ignored on purpose: this notifier does not honour cancellation
                }
            }
        }
    }

    private static RawSubmission picture() {
        return new RawSubmission(
                null, "look", null, null, List.of(Samples.of(FileKind.PNG)), null, null);
    }

    @Test
    void a_stuck_notifier_holds_one_notification_and_is_skipped_until_it_returns()
            throws InterruptedException {
        var stuck = new StuckNotifier();
        var other = new RecordingNotifier();
        var service =
                FeedbackService.builder(new MemoryFeedbackStore())
                        .files(new MemoryFileStore())
                        .notifiers(List.of(stuck, other))
                        .dispatcher(NotificationDispatcher.INLINE)
                        .notifyTimeout(Duration.ofMillis(100))
                        .build();
        try {
            for (int i = 0; i < 5; i++) {
                service.submit(picture(), SubmissionContext.ANONYMOUS);
            }
            assertThat(stuck.sends.get()).as("sends while stuck").isEqualTo(1);
            assertThat(other.notifications).hasSize(5);
        } finally {
            stuck.release.countDown();
        }
        // Once it returns, it is used again.
        long deadline = System.nanoTime() + Duration.ofSeconds(5).toNanos();
        while (stuck.sends.get() < 2 && System.nanoTime() < deadline) {
            service.submit(picture(), SubmissionContext.ANONYMOUS);
            Thread.sleep(20);
        }
        assertThat(stuck.sends.get()).isGreaterThanOrEqualTo(2);
    }
}
