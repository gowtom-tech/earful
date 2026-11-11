package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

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
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.filesNote()).isEqualTo("3 could not be stored; shown here only");
        assertThat(ping.filesNote()).contains("3");
    }

    @Test
    void a_failing_report_store_leaves_no_files_and_the_error_is_the_store_s() {
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () ->
                                service(new ThrowingStore(), files, notifier)
                                        .submit(threePictures(), SubmissionContext.ANONYMOUS))
                .isInstanceOf(Exception.class)
                .hasMessageContaining("database down");
        assertThat(files.files).isEmpty();
        assertThat(notifier.notifications).isEmpty();
        assertThat(notifier.notifications).hasSize(0);
    }

    @Test
    void cleanup_is_best_effort_and_never_replaces_the_original_error() {
        var files = new DeleteThrows(new MemoryFileStore());
        var notifier = new RecordingNotifier();

        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () ->
                                service(new ThrowingStore(), files, notifier)
                                        .submit(threePictures(), SubmissionContext.ANONYMOUS))
                .isInstanceOf(Exception.class)
                .hasMessageContaining("database down");
        // The delete that ran before the store error should still be counted.
        assertThat(files.deleteCalls).isEqualTo(1);
        assertThat(notifier.notifications).hasSize(0);
    }

    @Test
    void deletes_exactly_the_contract_keys() {
        var files = new DeleteThrows(new MemoryFileStore());

        org.assertj.core.api.Assertions.assertThatThrownBy(
                        () ->
                                service(new ThrowingStore(), files, new RecordingNotifier())
                                        .submit(threePictures(), SubmissionContext.ANONYMOUS))
                .isInstanceOf(Exception.class);

        var deletedKeys = files.deletedKeys.get(0);
        assertThat(deletedKeys).hasSize(3);
        assertThat(deletedKeys.get(0)).matches("^[0-9a-f-]{36}/1\\.png$");
        assertThat(deletedKeys.get(1)).endsWith("/2.jpg");
        assertThat(deletedKeys.get(2)).endsWith("/3.gif");
        assertThat(deletedKeys.get(2)).endsWith(".gif");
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
                // Build the contract key.
                var key = String.format("%s/%d.%s", reportId.toString(), i + 1, af.extension());
                inner.files.put(key, new MemoryFileStore.Stored(af.contentType(), af.bytes()));
                stored.add(new StoredFile(key, af.contentType(), af.bytes().length));
                // If i > 0, shift the previous file to make room for the new one.
                if (i > 0) {
                    var oldKey = String.format("%s/1.%s", reportId.toString(), af.extension());
                    var newKey =
                            String.format("%s/%d.%s", reportId.toString(), i + 1, af.extension());
                    var existing = inner.files.remove(oldKey);
                    if (existing != null) {
                        inner.files.put(newKey, existing);
                    }
                }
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
        final java.util.List<List<String>> deletedKeys = new java.util.ArrayList<>();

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
