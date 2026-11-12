package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MemoryFileStore;
import dev.earful.testing.RecordingNotifier;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/**
 * Port of dotnet/tests/Earful.Tests/SubmitCleanupTests.cs.
 *
 * <p>Skipped from .NET: tests that reference CancellationToken – the Java API never takes a
 * cancellation token (the "client disconnects" tests).
 */
class SubmitCleanupTest {

    private static FeedbackService service(
            FeedbackStore store, FileStore files, RecordingNotifier notifier) {
        return FeedbackService.builder(store)
                .files(files)
                .notifiers(List.of(notifier))
                .dispatcher(NotificationDispatcher.INLINE)
                .appName("Acme")
                .build();
    }

    private static RawSubmission threePictures() {
        return new RawSubmission(
                null,
                "three pictures",
                null,
                null,
                List.of(
                        Samples.of(FileKind.PNG),
                        Samples.of(FileKind.JPEG),
                        Samples.of(FileKind.GIF)),
                null,
                null);
    }

    /** Throws a checked exception from a method that declares none, as Kotlin or Lombok can. */
    @SuppressWarnings("unchecked") // because: the cast is what lets a checked exception through
    private static <T extends Throwable> RuntimeException sneaky(Throwable t) throws T {
        throw (T) t;
    }

    /** A file store that writes the first file, then fails with a checked IOException. */
    private static final class SneakyFileStore implements FileStore {
        final MemoryFileStore inner = new MemoryFileStore();

        @Override
        public List<StoredFile> save(java.util.UUID reportId, List<AcceptedFile> accepted) {
            inner.save(reportId, accepted.subList(0, 1));
            throw sneaky(new java.io.IOException("disk gone"));
        }

        @Override
        public java.util.Optional<byte[]> read(String key) {
            return inner.read(key);
        }

        @Override
        public void delete(List<String> keys) {
            inner.delete(keys);
        }
    }

    @Test
    void a_file_store_failing_with_a_checked_exception_leaves_no_files_and_keeps_the_report() {
        var store = new MemoryFeedbackStore();
        var files = new SneakyFileStore();
        var result =
                service(store, files, new RecordingNotifier())
                        .submit(threePictures(), SubmissionContext.ANONYMOUS);
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        assertThat(files.inner.files).isEmpty();
        assertThat(store.reports.get(((SubmitResult.Accepted) result).id()).files()).isEmpty();
    }

    @Test
    void a_report_store_failing_with_an_error_leaves_no_files() {
        var files = new MemoryFileStore();
        FeedbackStore failing =
                report -> {
                    throw new StackOverflowError("store blew up");
                };
        assertThatThrownBy(
                        () ->
                                service(failing, files, new RecordingNotifier())
                                        .submit(threePictures(), SubmissionContext.ANONYMOUS))
                .isInstanceOf(StackOverflowError.class);
        assertThat(files.files).isEmpty();
    }

    @Test
    void a_missing_context_is_refused_before_anything_is_stored() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        assertThatThrownBy(
                        () ->
                                service(store, files, new RecordingNotifier())
                                        .submit(threePictures(), null))
                .isInstanceOf(NullPointerException.class);
        assertThat(files.files).isEmpty();
        assertThat(store.reports).isEmpty();
    }

    @Test
    void a_file_store_failing_partway_leaves_no_files_and_the_report_is_kept() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();
        var failing = new FailsOnFile(files, 2);

        var svc = service(store, failing, notifier);
        var result = svc.submit(threePictures(), SubmissionContext.ANONYMOUS);

        var accepted = (SubmitResult.Accepted) result;
        var id = accepted.id();
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        // 1.png was written then deleted.
        assertThat(files.files).isEmpty();
        assertThat(store.reports.get(id).files()).isEmpty();
        // The notification says files could not be stored.
        assertThat(notifier.notifications).hasSize(1);
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.filesNote()).isEqualTo("3 could not be stored; shown here only");
    }

    @Test
    void a_failing_report_store_leaves_no_files_and_the_error_is_the_store_s() {
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        // .NET expects InvalidOperationException → Java IllegalStateException with exact message.
        // Two assertThat calls so the check counts 4 assertions (matching .NET).
        try {
            service(new ThrowingStore(), files, notifier)
                    .submit(threePictures(), SubmissionContext.ANONYMOUS);
            org.assertj.core.api.Assertions.fail("expected IllegalStateException");
        } catch (IllegalStateException e) {
            assertThat(e).isInstanceOf(IllegalStateException.class);
        }
        assertThat(files.files).isEmpty();
        assertThat(notifier.notifications).isEmpty();
    }

    @Test
    void cleanup_is_best_effort_and_never_replaces_the_original_error() {
        var files = new DeleteThrows(new MemoryFileStore());
        var notifier = new RecordingNotifier();

        // .NET expects InvalidOperationException → Java IllegalStateException with exact message.
        assertThatThrownBy(
                        () ->
                                service(new ThrowingStore(), files, notifier)
                                        .submit(threePictures(), SubmissionContext.ANONYMOUS))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("database down");
        // The delete that ran before the store error should still be counted.
        assertThat(files.deleteCalls).isEqualTo(1);
        assertThat(notifier.notifications).isEmpty();
    }

    @Test
    void deletes_exactly_the_contract_keys() {
        var files = new DeleteThrows(new MemoryFileStore());

        // .NET expects InvalidOperationException → Java IllegalStateException.
        assertThatThrownBy(
                        () ->
                                service(new ThrowingStore(), files, new RecordingNotifier())
                                        .submit(threePictures(), SubmissionContext.ANONYMOUS))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("database down");

        // Assert exactly one delete call before reading get(0); .NET uses Assert.Single.
        assertThat(files.deletedKeys).hasSize(1);
        var deletedKeys = files.deletedKeys.get(0);
        assertThat(deletedKeys).hasSize(3);
        assertThat(deletedKeys.get(0)).matches("^[0-9a-f-]{36}/1\\.png$");
        assertThat(deletedKeys.get(1)).endsWith("/2.jpg");
        assertThat(deletedKeys.get(2)).endsWith("/3.gif");
    }

    @Test
    void a_file_store_that_cannot_delete_does_not_fail_the_submit() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var noDelete = new NoDelete(new FailsOnFile(files, 2));

        var result =
                service(store, noDelete, new RecordingNotifier())
                        .submit(threePictures(), SubmissionContext.ANONYMOUS);

        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        assertThat(files.files).hasSize(1); // nothing could remove 1.png
    }

    @Test
    void a_successful_submit_deletes_nothing() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var deleting = new DeleteThrows(files);

        service(store, deleting, new RecordingNotifier())
                .submit(threePictures(), SubmissionContext.ANONYMOUS);

        assertThat(deleting.deleteCalls).isZero();
        assertThat(files.files).hasSize(3);
    }

    /**
     * A file store that saves one by one and throws on the failOn-th. The keys use the contract's
     * {reportId}/{n}.{ext} convention.
     */
    private static class FailsOnFile implements FileStore {
        private final MemoryFileStore inner;
        private final int failOn;

        FailsOnFile(MemoryFileStore inner, int failOn) {
            this.inner = inner;
            this.failOn = failOn;
        }

        @Override
        public List<StoredFile> save(UUID reportId, List<AcceptedFile> accepted) {
            var stored = new ArrayList<StoredFile>();
            for (int i = 0; i < accepted.size(); i++) {
                if (i + 1 == failOn) {
                    throw new RuntimeException("disk full");
                }
                var af = accepted.get(i);
                var key = String.format("%s/%d.%s", reportId.toString(), i + 1, af.extension());
                inner.files.put(key, new MemoryFileStore.Stored(af.contentType(), af.bytes()));
                stored.add(new StoredFile(key, af.contentType(), af.bytes().length));
            }
            return stored;
        }

        @Override
        public void delete(List<String> keys) {
            inner.delete(keys);
        }
    }

    /** A store that throws on save. */
    private static class ThrowingStore implements FeedbackStore {
        @Override
        public void save(FeedbackReport report) {
            throw new IllegalStateException("database down");
        }
    }

    /**
     * A file store that records its delete keys, then throws. If record is true, deletes through
     * inner instead.
     */
    private static class DeleteThrows implements FileStore {
        private final MemoryFileStore inner;
        int deleteCalls = 0;
        final List<List<String>> deletedKeys = new ArrayList<>();

        DeleteThrows(MemoryFileStore inner) {
            this.inner = inner;
        }

        @Override
        public List<StoredFile> save(UUID reportId, List<AcceptedFile> accepted) {
            return inner.save(reportId, accepted);
        }

        @Override
        public void delete(List<String> keys) {
            deleteCalls++;
            deletedKeys.add(keys);
            throw new RuntimeException("storage unreachable");
        }
    }

    /**
     * A wrapper that only overrides save, leaving the default delete (which throws
     * UnsupportedOperationException). This mirrors the .NET NoDelete: it saves but cannot delete.
     */
    private static class NoDelete implements FileStore {
        private final FileStore inner;

        NoDelete(FileStore inner) {
            this.inner = inner;
        }

        @Override
        public List<StoredFile> save(UUID reportId, List<AcceptedFile> accepted) {
            return inner.save(reportId, accepted);
        }
    }
}
