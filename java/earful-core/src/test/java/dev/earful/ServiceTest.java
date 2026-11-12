package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MemoryFileStore;
import dev.earful.testing.RecordingNotifier;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import org.junit.jupiter.api.Test;

/**
 * Port of dotnet/tests/Earful.Tests/ServiceTests.cs for FeedbackService, NotificationQueue, and
 * TokenBucketRateLimiter.
 */
class ServiceTest {

    // -----------------------------------------------------------------------
    // Skipped from .NET: NotificationTextTests, ReportRefTests – covered by
    // NotificationTextTest.java and ReportRefTest.java.
    //
    // Skipped from .NET: tests that reference CancellationToken directly –
    // the Java API never takes a cancellation token.
    // -----------------------------------------------------------------------

    private static final Clock FIXED_CLOCK =
            Clock.fixed(Instant.parse("2026-11-07T10:00:00Z"), ZoneOffset.UTC);

    private static FeedbackService service(
            FeedbackStore store,
            FileStore files,
            List<Notifier> notifiers,
            NotificationDispatcher dispatcher) {
        return FeedbackService.builder(store)
                .notifiers(notifiers)
                .dispatcher(dispatcher)
                .appName("Acme")
                .files(files)
                .clock(FIXED_CLOCK)
                .build();
    }

    private static FeedbackService service(
            FeedbackStore store, FileStore files, List<Notifier> notifiers) {
        return service(store, files, notifiers, NotificationDispatcher.INLINE);
    }

    // -----------------------------------------------------------------------
    // FeedbackService tests
    // -----------------------------------------------------------------------

    @Test
    void stores_the_report_and_pings_without_the_email() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var result =
                service(store, files, List.of(notifier))
                        .submit(
                                new RawSubmission(
                                        "bug",
                                        "Checkout fails",
                                        "me@example.com",
                                        "/checkout?step=2",
                                        List.of(),
                                        null,
                                        null),
                                new SubmissionContext("user-1", "sam", null, null));

        var accepted = (SubmitResult.Accepted) result;
        var id = accepted.id();
        var report = store.reports.get(id);
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        assertThat(report.category()).isEqualTo("bug");
        assertThat(report.message()).isEqualTo("Checkout fails");
        assertThat(report.contactEmail()).isEqualTo("me@example.com");
        assertThat(report.page()).isEqualTo("/checkout");
        assertThat(report.reporterId()).isEqualTo("user-1");
        assertThat(report.status()).isEqualTo("new");
        assertThat(report.createdAt()).isEqualTo(Instant.parse("2026-11-07T10:00:00Z"));

        assertThat(notifier.notifications).hasSize(1);
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.title()).isEqualTo("Acme feedback: bug");
        assertThat(ping.replyPossible()).isTrue();
        assertThat(ping.reporterLabel()).isEqualTo("sam");
        assertThat(ping.shortRef()).isEqualTo(id.toString().substring(0, 8));
        // .NET checks ping.toString() and NotificationText.render(ping) for email containment.
        assertThat(ping.toString()).doesNotContain("me@example.com");
        assertThat(NotificationText.render(ping)).doesNotContain("me@example.com");
    }

    @Test
    void does_nothing_when_validation_fails() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var result =
                service(store, files, List.of(notifier))
                        .submit(
                                new RawSubmission(null, "", null, null, List.of(), null, null),
                                SubmissionContext.ANONYMOUS);

        assertThat(result).isInstanceOf(SubmitResult.Invalid.class);
        assertThat(store.reports).isEmpty();
        assertThat(notifier.notifications).isEmpty();
    }

    @Test
    void stores_files_under_the_report_id_and_sends_them_along() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var result =
                service(store, files, List.of(notifier))
                        .submit(
                                new RawSubmission(
                                        null,
                                        "see pics",
                                        null,
                                        null,
                                        List.of(
                                                Samples.of(FileKind.PNG),
                                                Samples.of(FileKind.WEBM)),
                                        null,
                                        null),
                                SubmissionContext.ANONYMOUS);

        var accepted = (SubmitResult.Accepted) result;
        var id = accepted.id();
        var filesList = store.reports.get(id).files();
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        // .NET checks the full stored list exactly.
        assertThat(filesList)
                .hasSize(2)
                .containsExactly(
                        new StoredFile(id + "/1.png", "image/png", 64),
                        new StoredFile(id + "/2.webm", "video/webm", 64));
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.files()).hasSize(2);
        // .NET asserts exact file names on the ping.
        assertThat(ping.files())
                .extracting(NotificationFile::name)
                .containsExactly("1.png", "2.webm");
        assertThat(ping.filesNote()).isEqualTo("1 picture, 1 video");
    }

    @Test
    void keeps_the_report_when_the_file_store_fails() {
        var store = new MemoryFeedbackStore();
        var notifier = new RecordingNotifier();

        var result =
                service(store, new FailingFileStore(), List.of(notifier))
                        .submit(
                                new RawSubmission(
                                        null,
                                        "x",
                                        null,
                                        null,
                                        List.of(Samples.of(FileKind.PNG), Samples.of(FileKind.GIF)),
                                        null,
                                        null),
                                SubmissionContext.ANONYMOUS);

        var accepted = (SubmitResult.Accepted) result;
        var id = accepted.id();
        var report = store.reports.get(id);
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        assertThat(report.files()).isEmpty();
        assertThat(notifier.notifications).hasSize(1);
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.files()).hasSize(2);
        assertThat(ping.filesNote()).isEqualTo("2 could not be stored; shown here only");
    }

    @Test
    void treats_a_missing_file_store_like_a_failing_one() {
        var store = new MemoryFeedbackStore();
        var notifier = new RecordingNotifier();

        // null files → no file store at all.
        var svc =
                FeedbackService.builder(store)
                        .notifiers(List.of(notifier))
                        .appName("Acme")
                        .clock(FIXED_CLOCK)
                        .dispatcher(NotificationDispatcher.INLINE)
                        .build();

        svc.submit(
                new RawSubmission(
                        null, "x", null, null, List.of(Samples.of(FileKind.PNG)), null, null),
                SubmissionContext.ANONYMOUS);

        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.filesNote()).isEqualTo("1 could not be stored; shown here only");
        assertThat(notifier.notifications).hasSize(1);
    }

    @Test
    void notifies_nobody_when_the_report_cannot_be_stored() {
        var notifier = new RecordingNotifier();
        var svc =
                FeedbackService.builder(new BrokenStore())
                        .notifiers(List.of(notifier))
                        .appName("Acme")
                        .dispatcher(NotificationDispatcher.INLINE)
                        .build();

        // .NET expects InvalidOperationException → Java IllegalStateException with exact message.
        assertThatThrownBy(
                        () ->
                                svc.submit(
                                        new RawSubmission(
                                                null, "x", null, null, List.of(), null, null),
                                        SubmissionContext.ANONYMOUS))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("db down");
        assertThat(notifier.notifications).isEmpty();
    }

    @Test
    void stores_before_it_notifies() {
        @SuppressWarnings("unchecked")
        var order = new ArrayList<String>();
        var store = new SpyStore(order);
        var notifier = new SpyNotifier(order);

        var svc =
                FeedbackService.builder(store)
                        .notifiers(List.of(notifier))
                        .dispatcher(NotificationDispatcher.INLINE)
                        .appName("Acme")
                        .build();

        svc.submit(
                new RawSubmission(null, "x", null, null, List.of(), null, null),
                SubmissionContext.ANONYMOUS);

        assertThat(order).containsExactly("store", "notify");
    }

    @Test
    void isolates_notifiers() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var goodNotifier = new RecordingNotifier();

        var svc =
                FeedbackService.builder(store)
                        .files(files)
                        .notifiers(List.of(new FailingNotifier(), goodNotifier))
                        .appName("Acme")
                        .clock(FIXED_CLOCK)
                        .dispatcher(NotificationDispatcher.INLINE)
                        .build();

        var result =
                svc.submit(
                        new RawSubmission(null, "x", null, null, List.of(), null, null),
                        SubmissionContext.ANONYMOUS);

        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        assertThat(goodNotifier.notifications).hasSize(1);
    }

    @Test
    void answers_before_queued_delivery_happens() throws Exception {
        // The notifier holds delivery until released, so "answered before delivery" is observed,
        // not raced against the queue's own thread.
        var release = new CountDownLatch(1);
        var delivered = new CopyOnWriteArrayList<FeedbackNotification>();
        Notifier held =
                new Notifier() {
                    @Override
                    public String name() {
                        return "held";
                    }

                    @Override
                    public void send(FeedbackNotification notification)
                            throws InterruptedException {
                        release.await();
                        delivered.add(notification);
                    }
                };
        var queue = new NotificationQueue();
        try {
            var result =
                    FeedbackService.builder(new MemoryFeedbackStore())
                            .notifiers(List.of(held))
                            .dispatcher(queue)
                            .clock(FIXED_CLOCK)
                            .build()
                            .submit(
                                    new RawSubmission(null, "x", null, null, List.of(), null, null),
                                    SubmissionContext.ANONYMOUS);
            assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
            assertThat(delivered).isEmpty();
            release.countDown();
            assertThat(queue.awaitIdle(java.time.Duration.ofSeconds(5))).isTrue();
            assertThat(delivered).hasSize(1);
        } finally {
            queue.close();
        }
    }

    @Test
    void caps_the_user_agent() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var svc =
                FeedbackService.builder(store)
                        .files(files)
                        .notifiers(List.of(notifier))
                        .appName("Acme")
                        .clock(FIXED_CLOCK)
                        .build();

        var result =
                svc.submit(
                        new RawSubmission(null, "x", null, null, List.of(), null, null),
                        new SubmissionContext(null, null, "u".repeat(400), null));

        var id = ((SubmitResult.Accepted) result).id();
        var report = store.reports.get(id);
        assertThat(report.userAgent()).hasSize(300);
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
    }

    // -----------------------------------------------------------------------
    // NotificationQueue tests
    // -----------------------------------------------------------------------

    @Test
    void delivers_in_order_off_the_caller() throws Exception {
        // Delivery is held until both are dispatched: "off the caller" is observed, not raced.
        var hold = new CountDownLatch(1);
        var seen = new CopyOnWriteArrayList<String>();
        java.util.function.Consumer<FeedbackNotification> deliver =
                n -> {
                    awaitQuietly(hold);
                    seen.add(n.message());
                };
        try (var queue = new NotificationQueue()) {
            queue.dispatch(makeNotification("a"), deliver);
            queue.dispatch(makeNotification("b"), deliver);
            assertThat(seen).isEmpty();
            hold.countDown();
            assertThat(queue.awaitIdle(java.time.Duration.ofSeconds(5))).isTrue();
            assertThat(seen).containsExactly("a", "b");
        }
    }

    @Test
    void drops_new_notifications_when_full() throws Exception {
        // Capacity 1 bounds what waits: "a" is being delivered, "b" waits, "c" finds the queue
        // full.
        var started = new CountDownLatch(1);
        var hold = new CountDownLatch(1);
        var seen = new CopyOnWriteArrayList<String>();
        java.util.function.Consumer<FeedbackNotification> deliver =
                n -> {
                    started.countDown();
                    awaitQuietly(hold);
                    seen.add(n.message());
                };
        try (var queue = new NotificationQueue(1, 48L * 1024 * 1024)) {
            queue.dispatch(makeNotification("a"), deliver);
            assertThat(started.await(5, java.util.concurrent.TimeUnit.SECONDS)).isTrue();
            queue.dispatch(makeNotification("b"), deliver);
            queue.dispatch(makeNotification("c"), deliver);
            hold.countDown();
            assertThat(queue.awaitIdle(java.time.Duration.ofSeconds(5))).isTrue();
            assertThat(seen).containsExactly("a", "b");
        }
    }

    private static void awaitQuietly(CountDownLatch latch) {
        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    @Test
    void sends_text_alone_over_the_memory_budget_and_releases_it() throws Exception {
        // Delivery is held until the assertions on the queued bytes are made: the queue delivers on
        // its own thread, and a file's bytes count against the budget until it is delivered.
        var hold = new CountDownLatch(1);
        var seen = new CopyOnWriteArrayList<FeedbackNotification>();
        java.util.function.Consumer<FeedbackNotification> deliver =
                n -> {
                    try {
                        hold.await();
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                    seen.add(n);
                };
        var queue2 = new NotificationQueue(200, 100);
        try {
            queue2.dispatch(makeNotificationWithFiles("a", 80), deliver);
            queue2.dispatch(makeNotificationWithFiles("b", 80), deliver);
            assertThat(queue2.queuedFileBytes()).isEqualTo(80);
            hold.countDown();
            assertThat(queue2.awaitIdle(java.time.Duration.ofSeconds(5))).isTrue();
            assertThat(queue2.queuedFileBytes()).isEqualTo(0);
            assertThat(seen).extracting(n -> n.files().size()).containsExactly(1, 0);
            assertThat(seen.get(1).filesNote()).isEqualTo("1 picture");
            queue2.dispatch(makeNotificationWithFiles("c", 80), deliver);
            assertThat(queue2.awaitIdle(java.time.Duration.ofSeconds(5))).isTrue();
            assertThat(seen.get(2).files()).hasSize(1);
        } finally {
            queue2.close();
        }
    }

    @Test
    void keeps_going_after_a_failed_delivery() throws Exception {
        var queue = new NotificationQueue();
        var seen = new CopyOnWriteArrayList<String>();
        java.util.function.Consumer<FeedbackNotification> deliver =
                n -> {
                    if (n.message().equals("a")) {
                        throw new RuntimeException("boom");
                    }
                    seen.add(n.message());
                };

        queue.dispatch(makeNotification("a"), deliver);
        queue.dispatch(makeNotification("b"), deliver);

        queue.close();
        assertThat(queue.awaitIdle(java.time.Duration.ofSeconds(5))).isTrue();

        assertThat(seen).containsExactly("b");
    }

    // -----------------------------------------------------------------------
    // TokenBucketRateLimiter tests
    // -----------------------------------------------------------------------

    @Test
    void allows_a_burst_then_refills() {
        var clock = new FixedClock(Instant.parse("2026-01-01T00:00:00Z"));
        var limiter = new TokenBucketRateLimiter(2, 0.5, 10_000, clock);

        assertThat(limiter.take("a").allowed()).isTrue();
        assertThat(limiter.take("a").allowed()).isTrue();
        var third = limiter.take("a");
        assertThat(third.allowed()).isFalse();
        assertThat(third.retryAfterSeconds()).isEqualTo(2);

        assertThat(limiter.take("b").allowed()).isTrue();

        // Advance 2 seconds → 1 token refilled for "a".
        clock.advance(java.time.Duration.ofSeconds(2));
        assertThat(limiter.take("a").allowed()).isTrue();
    }

    @Test
    void forgets_least_recently_used_keys() {
        var limiter =
                new TokenBucketRateLimiter(
                        1, 0, 2, new FixedClock(Instant.parse("2026-01-01T00:00:00Z")));

        limiter.take("a");
        limiter.take("b");
        limiter.take("c");
        // "a" should have been evicted; "b" or "c" still in.
        assertThat(limiter.take("a").allowed()).isTrue();
        assertThat(limiter.take("c").allowed()).isFalse();
    }

    // -----------------------------------------------------------------------
    // Helpers and test doubles
    // -----------------------------------------------------------------------

    private static FeedbackNotification makeNotification(String message) {
        return new FeedbackNotification(
                UUID.randomUUID(),
                "Feedback: bug",
                "bug",
                message,
                null,
                false,
                null,
                Instant.now(),
                List.of(),
                null);
    }

    private static FeedbackNotification makeNotificationWithFiles(String message, int fileBytes) {
        byte[] file = new byte[fileBytes];
        return new FeedbackNotification(
                UUID.randomUUID(),
                "Feedback: bug",
                "bug",
                message,
                null,
                false,
                null,
                Instant.now(),
                List.of(new NotificationFile("1.png", "image/png", file, true)),
                "1 picture");
    }

    /** A file store that throws on save. */
    private static class FailingFileStore implements FileStore {
        @Override
        public List<StoredFile> save(UUID reportId, List<AcceptedFile> files) {
            throw new RuntimeException("disk full");
        }
    }

    /** A store that always throws on save. */
    private static class BrokenStore implements FeedbackStore {
        @Override
        public void save(FeedbackReport report) {
            throw new IllegalStateException("db down");
        }
    }

    /** Records the order of store/notify calls. */
    private static class SpyStore implements FeedbackStore {
        private final List<String> order;

        SpyStore(List<String> order) {
            this.order = order;
        }

        @Override
        public void save(FeedbackReport report) {
            order.add("store");
        }
    }

    /** Records the order of store/notify calls. */
    private static class SpyNotifier implements Notifier {
        private final List<String> order;

        SpyNotifier(List<String> order) {
            this.order = order;
        }

        @Override
        public String name() {
            return "spy";
        }

        @Override
        public void send(FeedbackNotification notification) {
            order.add("notify");
        }
    }

    /** A notifier that always throws. */
    private static class FailingNotifier implements Notifier {
        @Override
        public String name() {
            return "failing";
        }

        @Override
        public void send(FeedbackNotification notification) {
            throw new RuntimeException("boom");
        }
    }

    /** A clock that can be advanced programmatically. */
    private static class FixedClock extends Clock {
        private Instant time;

        FixedClock(Instant instant) {
            this.time = instant;
        }

        void advance(java.time.Duration delta) {
            time = time.plus(delta);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Instant instant() {
            return time;
        }
    }
}
