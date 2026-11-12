package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.FileScanner.Status;
import dev.earful.FileScanner.Verdict;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MemoryFileStore;
import dev.earful.testing.RecordingNotifier;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeoutException;
import org.junit.jupiter.api.Test;

/** Port of dotnet/tests/Earful.Tests/AttachmentTests.cs – selected tests only. */
class AttachmentPipelineTest {

    private FeedbackReport submit(
            FeedbackService svc, MemoryFeedbackStore store, byte[]... fileBytes) {
        var raw = new RawSubmission(null, "look", null, null, List.of(fileBytes), null, null);
        var result = svc.submit(raw, SubmissionContext.ANONYMOUS);
        var accepted = (SubmitResult.Accepted) result;
        return store.reports.get(accepted.id());
    }

    /** What the service logged, as (level, message). */
    private final RecordingLogger log = new RecordingLogger();

    private static final class RecordingLogger implements System.Logger {
        final java.util.List<java.util.Map.Entry<Level, String>> lines =
                new java.util.concurrent.CopyOnWriteArrayList<>();

        @Override
        public String getName() {
            return "test";
        }

        @Override
        public boolean isLoggable(Level level) {
            return true;
        }

        @Override
        public void log(
                Level level, java.util.ResourceBundle bundle, String msg, Throwable thrown) {
            lines.add(java.util.Map.entry(level, msg));
        }

        @Override
        public void log(
                Level level, java.util.ResourceBundle bundle, String format, Object... params) {
            lines.add(
                    java.util.Map.entry(
                            level,
                            params == null
                                    ? format
                                    : java.text.MessageFormat.format(format, params)));
        }

        boolean hasError(String containing) {
            return lines.stream()
                    .anyMatch(l -> l.getKey() == Level.ERROR && l.getValue().contains(containing));
        }
    }

    private FeedbackService service(
            MemoryFeedbackStore store,
            MemoryFileStore files,
            RecordingNotifier notifier,
            boolean allowVideo,
            boolean dangerouslyKeepOriginalFiles,
            boolean dangerouslySkipDimensionLimits,
            boolean dangerouslyFailOpenOnScanError,
            List<FileSanitizer> sanitizers,
            FileScanner scanner,
            FeedbackLimits limits) {
        var att =
                new AttachmentOptions(
                        allowVideo,
                        dangerouslyKeepOriginalFiles,
                        dangerouslySkipDimensionLimits,
                        dangerouslyFailOpenOnScanError,
                        false);
        var svcBuilder =
                FeedbackService.builder(store)
                        .files(files)
                        .notifiers(List.of(notifier))
                        .dispatcher(NotificationDispatcher.INLINE)
                        .appName("Acme")
                        .attachments(att)
                        .logger(log);
        if (limits != null) {
            svcBuilder.limits(limits);
        }
        if (!sanitizers.isEmpty()) {
            svcBuilder.sanitizers(sanitizers);
        }
        if (scanner != null) {
            svcBuilder.scanner(scanner);
        }
        return svcBuilder.build();
    }

    // -----------------------------------------------------------------------
    // Tests
    // -----------------------------------------------------------------------

    @Test
    void stores_the_sanitized_bytes_not_the_uploaded_ones() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        byte[] gps = Contract.bytes("sanitize/cases/jpeg-exif-gps.input");
        byte[] polyglot = Contract.bytes("sanitize/cases/png-appended-zip.input");

        submit(
                service(store, files, notifier, true, false, false, false, List.of(), null, null),
                store,
                gps,
                polyglot);

        var stored =
                files.files.entrySet().stream()
                        .sorted(java.util.Map.Entry.comparingByKey())
                        .map(e -> e.getValue().bytes())
                        .toList();
        assertThat(stored.get(0).length).isLessThan(gps.length);
        assertThat(new String(stored.get(0), java.nio.charset.StandardCharsets.ISO_8859_1))
                .doesNotContain("Phone");
        assertThat(stored.get(1)).isEqualTo(Contract.bytes("sanitize/cases/png-clean.input"));
        assertThat(notifier.notifications).hasSize(1);
        assertThat(notifier.notifications.peek().files())
                .extracting(f -> f.bytes().length)
                .containsExactlyElementsOf(stored.stream().map(x -> x.length).toList());
    }

    @Test
    void sanitizers_run_in_order_with_the_limits() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var seen = new ArrayList<String>();
        var limits = FeedbackLimits.DEFAULT.toBuilder().maxPixels(1234).build();
        var svc =
                service(
                        store,
                        files,
                        notifier,
                        true,
                        false,
                        false,
                        false,
                        List.of(new TrackingSanitizer("a", seen), new TrackingSanitizer("b", seen)),
                        null,
                        limits);
        submit(svc, store, Samples.of(FileKind.PNG), Samples.of(FileKind.GIF));

        assertThat(seen).containsExactly("a:0:1234", "b:0:1234", "a:1:1234", "b:1:1234");
        assertThat(files.files).hasSize(2);
    }

    @Test
    void a_failing_sanitizer_withholds_that_file_only() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var svc =
                service(
                        store,
                        files,
                        notifier,
                        true,
                        false,
                        false,
                        false,
                        List.of(new FailingSanitizer(FileKind.GIF)),
                        null,
                        null);
        var report = submit(svc, store, Samples.of(FileKind.PNG), Samples.of(FileKind.GIF));

        // Only the PNG should be stored – keys equal exactly [report.id() + "/1.png"].
        var keys = report.files().stream().map(StoredFile::key).toList();
        assertThat(keys).hasSize(1);
        assertThat(keys.get(0)).isEqualTo(report.id() + "/1.png");
        assertThat(files.files).hasSize(1);
        assertThat(log.hasError("sanitizer \"fail\" failed"))
                .as("an error log line names the sanitizer")
                .isTrue();

        // The notification should list only the PNG and say the GIF was withheld.
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.files()).hasSize(1);
        assertThat(ping.files().get(0).name()).isEqualTo("1.png");
        assertThat(ping.filesNote())
                .isEqualTo("1 picture; 1 file withheld (could not be sanitized)");
    }

    @Test
    void a_sanitizer_returning_another_kind_withholds_the_file() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var svc =
                service(
                        store,
                        files,
                        notifier,
                        true,
                        false,
                        false,
                        false,
                        List.of(new SwapSanitizer()),
                        null,
                        null);
        submit(svc, store, Samples.of(FileKind.PNG));

        // .NET asserts exact note and hasSize(1) on notifications.
        assertThat(notifier.notifications).hasSize(1);
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.filesNote()).isEqualTo("1 file withheld (could not be sanitized)");
    }

    @Test
    void the_scanner_sees_what_will_be_stored() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        var scanner = new FixedScanner(Verdict.CLEAN);
        byte[] polyglot = Contract.bytes("sanitize/cases/png-appended-zip.input");
        byte[] clean = Contract.bytes("sanitize/cases/png-clean.input");

        submit(
                service(
                        store, files, notifier, true, false, false, false, List.of(), scanner,
                        null),
                store,
                polyglot);

        // The scanner should have seen the sanitized version (clean).
        assertThat(scanner.scanned).hasSize(1);
        assertThat(scanner.scanned.get(0).bytes()).isEqualTo(clean);
        assertThat(files.files).hasSize(1);
    }

    @Test
    void fail_closed_not_stored_not_forwarded_report_kept() {
        var scanners =
                List.of(
                        new FileScanner() {
                            @Override
                            public String name() {
                                return "infected";
                            }

                            @Override
                            public Verdict scan(AcceptedFile file) {
                                return new Verdict(Status.INFECTED, "Eicar-Test-Signature");
                            }
                        },
                        new FileScanner() {
                            @Override
                            public String name() {
                                return "error";
                            }

                            @Override
                            public Verdict scan(AcceptedFile file) {
                                return new Verdict(Status.ERROR, "clamd down");
                            }
                        },
                        new ThrowingScanner(new RuntimeException("ECONNREFUSED")));
        for (var scanner : scanners) {
            var store = new MemoryFeedbackStore();
            var files = new MemoryFileStore();
            var notifier = new RecordingNotifier();

            var svc =
                    service(
                            store, files, notifier, true, false, false, false, List.of(), scanner,
                            null);
            var report = submit(svc, store, Samples.of(FileKind.PNG));
            assertThat(report.message()).isEqualTo("look");
            assertThat(report.files()).isEmpty();
            assertThat(files.files).isEmpty();
            assertThat(log.hasError("")).as("an error is logged for " + scanner.name()).isTrue();
            log.lines.clear();
            var ping = notifier.notifications.stream().findFirst().orElseThrow();
            assertThat(ping.files()).isEmpty();
            assertThat(ping.filesNote()).isEqualTo("1 file withheld (failed scan)");
            assertThat(notifier.notifications).hasSize(1);
        }
    }

    @Test
    void fail_open_keeps_files_on_scan_errors_but_never_infected_ones() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        // Error → fail open → files kept.
        var svc1 =
                service(
                        store,
                        files,
                        notifier,
                        true,
                        false,
                        false,
                        true,
                        List.of(),
                        new ThrowingScanner(new TimeoutException("timeout")),
                        null);
        submit(svc1, store, Samples.of(FileKind.PNG));

        assertThat(files.files).hasSize(1);
        var ping1 = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping1.filesNote()).isEqualTo("1 picture");
        assertThat(notifier.notifications).hasSize(1);

        // Infected → always withheld.
        var store2 = new MemoryFeedbackStore();
        var files2 = new MemoryFileStore();
        var notifier2 = new RecordingNotifier();

        var svc2 =
                service(
                        store2,
                        files2,
                        notifier2,
                        true,
                        false,
                        false,
                        true,
                        List.of(),
                        new FixedScanner(new Verdict(Status.INFECTED, "virus")),
                        null);
        submit(svc2, store2, Samples.of(FileKind.PNG), Samples.of(FileKind.PNG));

        assertThat(files2.files).isEmpty();
        var ping2 = notifier2.notifications.stream().findFirst().orElseThrow();
        assertThat(ping2.filesNote()).isEqualTo("2 files withheld (failed scan)");
        assertThat(notifier2.notifications).hasSize(1);
    }

    @Test
    void refuses_combinations_that_make_no_sense() {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();

        // Sanitizers + dangerouslyKeepOriginalFiles → "would never run"
        assertThatThrownBy(
                        () ->
                                FeedbackService.builder(store)
                                        .files(files)
                                        .notifiers(List.of(notifier))
                                        .dispatcher(NotificationDispatcher.INLINE)
                                        .attachments(
                                                new AttachmentOptions(
                                                        true, true, false, false, false))
                                        .sanitizers(
                                                List.of(
                                                        new TrackingSanitizer(
                                                                "a", new ArrayList<>())))
                                        .build())
                .isInstanceOf(IllegalStateException.class);
        assertThat(
                        throwableMessage(
                                () ->
                                        FeedbackService.builder(store)
                                                .files(files)
                                                .notifiers(List.of(notifier))
                                                .dispatcher(NotificationDispatcher.INLINE)
                                                .attachments(
                                                        new AttachmentOptions(
                                                                true, true, false, false, false))
                                                .sanitizers(
                                                        List.of(
                                                                new TrackingSanitizer(
                                                                        "a", new ArrayList<>())))
                                                .build()))
                .contains("would never run");

        // Sanitizers + dangerouslySkipDimensionLimits → "decompression bombs"
        assertThatThrownBy(
                        () ->
                                FeedbackService.builder(store)
                                        .files(files)
                                        .notifiers(List.of(notifier))
                                        .dispatcher(NotificationDispatcher.INLINE)
                                        .attachments(
                                                new AttachmentOptions(
                                                        true, false, true, false, false))
                                        .sanitizers(
                                                List.of(
                                                        new TrackingSanitizer(
                                                                "a", new ArrayList<>())))
                                        .build())
                .isInstanceOf(IllegalStateException.class);
        assertThat(
                        throwableMessage(
                                () ->
                                        FeedbackService.builder(store)
                                                .files(files)
                                                .notifiers(List.of(notifier))
                                                .dispatcher(NotificationDispatcher.INLINE)
                                                .attachments(
                                                        new AttachmentOptions(
                                                                true, false, true, false, false))
                                                .sanitizers(
                                                        List.of(
                                                                new TrackingSanitizer(
                                                                        "a", new ArrayList<>())))
                                                .build()))
                .contains("decompression bombs");

        // dangerouslyFailOpenOnScanError without a scanner → "needs a scanner"
        assertThatThrownBy(
                        () ->
                                FeedbackService.builder(store)
                                        .files(files)
                                        .notifiers(List.of(notifier))
                                        .dispatcher(NotificationDispatcher.INLINE)
                                        .attachments(
                                                new AttachmentOptions(
                                                        true, false, false, true, false))
                                        .build())
                .isInstanceOf(IllegalStateException.class);
        assertThat(
                        throwableMessage(
                                () ->
                                        FeedbackService.builder(store)
                                                .files(files)
                                                .notifiers(List.of(notifier))
                                                .dispatcher(NotificationDispatcher.INLINE)
                                                .attachments(
                                                        new AttachmentOptions(
                                                                true, false, false, true, false))
                                                .build()))
                .contains("needs a scanner");
    }

    // -----------------------------------------------------------------------
    // Test doubles
    // -----------------------------------------------------------------------

    private static class TrackingSanitizer implements FileSanitizer {
        private final String name;
        private final List<String> seen;

        TrackingSanitizer(String name, List<String> seen) {
            this.name = name;
            this.seen = seen;
        }

        @Override
        public String name() {
            return name;
        }

        @Override
        public AcceptedFile sanitize(AcceptedFile file, FeedbackLimits limits) {
            seen.add(name + ":" + file.index() + ":" + limits.maxPixels());
            return new AcceptedFile(file.index(), file.kind(), file.bytes());
        }
    }

    private static class FailingSanitizer implements FileSanitizer {
        private final FileKind failKind;

        FailingSanitizer(FileKind failKind) {
            this.failKind = failKind;
        }

        @Override
        public String name() {
            return "fail";
        }

        @Override
        public AcceptedFile sanitize(AcceptedFile file, FeedbackLimits limits) {
            if (file.kind() == failKind) {
                throw new IllegalStateException("cannot decode");
            }
            return new AcceptedFile(file.index(), file.kind(), file.bytes());
        }
    }

    /**
     * Keeps the original file.kind() and changes only the bytes to GIF, so kind and bytes disagree
     * (as in .NET). The .NET version does: file with { Bytes = SampleFiles.Create(FileKind.Gif) }.
     */
    private static class SwapSanitizer implements FileSanitizer {
        @Override
        public String name() {
            return "swap";
        }

        @Override
        public AcceptedFile sanitize(AcceptedFile file, FeedbackLimits limits) {
            return new AcceptedFile(file.index(), file.kind(), Samples.of(FileKind.GIF));
        }
    }

    /** A scanner that never answers until the test ends, like a stalled ClamAV. */
    private static final class HangingScanner implements FileScanner {
        final java.util.concurrent.CountDownLatch release =
                new java.util.concurrent.CountDownLatch(1);

        @Override
        public String name() {
            return "hanging";
        }

        @Override
        public Verdict scan(AcceptedFile file) throws InterruptedException {
            release.await();
            return new Verdict(Status.CLEAN, null);
        }
    }

    private FeedbackReport submitPastAHangingScanner(boolean failOpen) {
        var store = new MemoryFeedbackStore();
        var scanner = new HangingScanner();
        var service =
                FeedbackService.builder(store)
                        .files(new MemoryFileStore())
                        .dispatcher(NotificationDispatcher.INLINE)
                        .attachments(
                                new AttachmentOptions(true, false, false, failOpen, false)
                                        .withScanTimeout(java.time.Duration.ofMillis(200)))
                        .scanner(scanner)
                        .logger(log)
                        .build();
        try {
            return org.junit.jupiter.api.Assertions.assertTimeoutPreemptively(
                    java.time.Duration.ofSeconds(5),
                    () -> submit(service, store, Samples.of(FileKind.PNG)));
        } finally {
            scanner.release.countDown();
        }
    }

    @Test
    void a_scanner_that_never_answers_withholds_the_file_after_the_timeout() {
        FeedbackReport report = submitPastAHangingScanner(false);
        assertThat(report.files()).isEmpty();
        assertThat(log.lines).anyMatch(l -> l.getValue().contains("timed out"));
    }

    @Test
    void a_scanner_that_never_answers_keeps_the_file_only_when_failing_open() {
        assertThat(submitPastAHangingScanner(true).files()).hasSize(1);
    }

    @Test
    void logs_an_error_at_startup_for_each_dangerous_setting() {
        FeedbackService.builder(new MemoryFeedbackStore())
                .attachments(new AttachmentOptions(true, true, false, true, true))
                .scanner(new FixedScanner(FileScanner.Verdict.CLEAN))
                .logger(log)
                .build();
        assertThat(log.hasError("dangerouslyKeepOriginalFiles is on")).isTrue();
        assertThat(log.hasError("dangerouslyFailOpenOnScanError is on")).isTrue();
        assertThat(log.hasError("dangerouslyAllowMetadataTracks is on")).isTrue();
        assertThat(log.hasError("dangerouslySkipDimensionLimits")).isFalse();
    }

    @Test
    void logs_nothing_dangerous_by_default() {
        FeedbackService.builder(new MemoryFeedbackStore()).logger(log).build();
        assertThat(log.lines).noneMatch(l -> l.getValue().contains("DANGER"));
    }

    @Test
    void scans_time_out_after_30_seconds_by_default_and_never_after_zero() {
        assertThat(AttachmentOptions.DEFAULT.scanTimeout())
                .isEqualTo(java.time.Duration.ofSeconds(30));
        assertThat(new AttachmentOptions(true, false, false, false, false).scanTimeout())
                .isEqualTo(java.time.Duration.ofSeconds(30));
        assertThatThrownBy(() -> AttachmentOptions.DEFAULT.withScanTimeout(java.time.Duration.ZERO))
                .isInstanceOf(IllegalArgumentException.class);
    }

    private static class FixedScanner implements FileScanner {
        private final Verdict verdict;
        final List<AcceptedFile> scanned = new ArrayList<>();

        FixedScanner(Verdict verdict) {
            this.verdict = verdict;
        }

        @Override
        public String name() {
            return "fixed";
        }

        @Override
        public Verdict scan(AcceptedFile file) {
            scanned.add(file);
            return verdict;
        }
    }

    private static class ThrowingScanner implements FileScanner {
        private final Exception exception;

        ThrowingScanner(Exception exception) {
            this.exception = exception;
        }

        @Override
        public String name() {
            return "throwing";
        }

        @Override
        public Verdict scan(AcceptedFile file) {
            throw new RuntimeException(exception);
        }
    }

    private static String throwableMessage(java.util.concurrent.Callable<FeedbackService> builder) {
        try {
            builder.call();
            throw new AssertionError("expected failure");
        } catch (IllegalStateException e) {
            return e.getMessage();
        } catch (Exception e) {
            throw new AssertionError("unexpected", e);
        }
    }
}
