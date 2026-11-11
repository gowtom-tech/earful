package dev.earful;

import static org.assertj.core.api.Assertions.*;

import dev.earful.FileScanner.Status;
import dev.earful.FileScanner.Verdict;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MemoryFileStore;
import dev.earful.testing.RecordingNotifier;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

/** Port of dotnet/tests/Earful.Tests/AttachmentTests.cs – selected tests only. */
class AttachmentPipelineTest {

    private final MemoryFeedbackStore store = new MemoryFeedbackStore();
    private final MemoryFileStore files = new MemoryFileStore();
    private final RecordingNotifier notifier = new RecordingNotifier();

    private FeedbackService service(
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
                        dangerouslyFailOpenOnScanError);
        var svcBuilder =
                FeedbackService.builder(store)
                        .files(files)
                        .notifiers(List.of(notifier))
                        .dispatcher(NotificationDispatcher.INLINE)
                        .appName("Acme")
                        .attachments(att);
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

    private FeedbackReport submit(FeedbackService svc, byte[]... fileBytes) {
        var raw = new RawSubmission(null, "look", null, null, List.of(fileBytes), null, null);
        var result = svc.submit(raw, SubmissionContext.ANONYMOUS);
        var accepted = (SubmitResult.Accepted) result;
        return store.reports.get(accepted.id());
    }

    @Test
    void stores_the_sanitized_bytes_not_the_uploaded_ones() {
        byte[] gps = Contract.bytes("sanitize/cases/jpeg-exif-gps.input");
        byte[] polyglot = Contract.bytes("sanitize/cases/png-appended-zip.input");

        submit(service(true, false, false, false, List.of(), null, null), gps, polyglot);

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
        var seen = new ArrayList<String>();
        var limits = FeedbackLimits.DEFAULT.toBuilder().maxPixels(1234).build();
        var svc =
                service(
                        true,
                        false,
                        false,
                        false,
                        List.of(new TrackingSanitizer("a", seen), new TrackingSanitizer("b", seen)),
                        null,
                        limits);
        submit(svc, Samples.of(FileKind.PNG), Samples.of(FileKind.GIF));

        assertThat(seen).containsExactly("a:0:1234", "b:0:1234", "a:1:1234", "b:1:1234");
        assertThat(files.files).hasSize(2);
    }

    @Test
    void a_failing_sanitizer_withholds_that_file_only() {
        var svc =
                service(
                        true,
                        false,
                        false,
                        false,
                        List.of(new FailingSanitizer(FileKind.GIF)),
                        null,
                        null);
        var report = submit(svc, Samples.of(FileKind.PNG), Samples.of(FileKind.GIF));

        // Only the PNG should be stored.
        var keys = report.files().stream().map(StoredFile::key).toList();
        assertThat(keys).hasSize(1);
        assertThat(keys.get(0)).endsWith("/1.png");
        assertThat(files.files).hasSize(1);

        // The notification should list only the PNG and say the GIF was withheld.
        var ping = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping.files()).hasSize(1);
        assertThat(ping.files().get(0).name()).isEqualTo("1.png");
        assertThat(ping.filesNote())
                .isEqualTo("1 picture; 1 file withheld (could not be sanitized)");
    }

    @Test
    void a_sanitizer_returning_another_kind_withholds_the_file() {
        var svc = service(true, false, false, false, List.of(new SwapSanitizer()), null, null);
        submit(svc, Samples.of(FileKind.PNG));

        // The notification should say the file was withheld.
        var note = notifier.notifications.stream().findFirst().map(FeedbackNotification::filesNote);
        assertThat(note).isPresent();
        assertThat(note.get()).contains("could not be sanitized");
    }

    @Test
    void the_scanner_sees_what_will_be_stored() {
        var scanner = new FixedScanner(Verdict.CLEAN);
        byte[] polyglot = Contract.bytes("sanitize/cases/png-appended-zip.input");
        byte[] clean = Contract.bytes("sanitize/cases/png-clean.input");

        submit(service(true, false, false, false, List.of(), scanner, null), polyglot);

        // The scanner should have seen the sanitized version (clean).
        assertThat(scanner.scanned).hasSize(1);
        assertThat(scanner.scanned.get(0).bytes()).isEqualTo(clean);
        assertThat(files.files).hasSize(1);
    }

    @Test
    void fail_closed_not_stored_not_forwarded_report_kept() {
        // Test all three failure modes: infected, error, throw.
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
            var svc = service(true, false, false, false, List.of(), scanner, null);
            var report = submit(svc, Samples.of(FileKind.PNG));
            assertThat(report.message()).isEqualTo("look");
            assertThat(report.files()).isEmpty();
            assertThat(files.files).isEmpty();
            var ping = notifier.notifications.stream().findFirst().orElseThrow();
            assertThat(ping.files()).isEmpty();
            assertThat(ping.filesNote()).isEqualTo("1 file withheld (failed scan)");
            assertThat(ping.filesNote()).contains("withheld");
            assertThat(ping.filesNote()).contains("scan");
        }
    }

    @Test
    void fail_open_keeps_files_on_scan_errors_but_never_infected_ones() {
        // Error → fail open → files kept.
        var svc1 =
                service(
                        true,
                        false,
                        false,
                        true,
                        List.of(),
                        new FixedScanner(new Verdict(Status.ERROR, "timeout")),
                        null);
        submit(svc1, Samples.of(FileKind.PNG));

        assertThat(files.files).hasSize(1);
        var ping1 = notifier.notifications.stream().findFirst().orElseThrow();
        assertThat(ping1.filesNote()).isEqualTo("1 picture");

        // Infected → always withheld.
        files.files.clear();
        notifier.notifications.clear();

        var svc2 =
                service(
                        true,
                        false,
                        false,
                        true,
                        List.of(),
                        new FixedScanner(new Verdict(Status.INFECTED, "virus")),
                        null);
        submit(svc2, Samples.of(FileKind.PNG), Samples.of(FileKind.PNG));

        assertThat(files.files).isEmpty();
        var note = notifier.notifications.stream().findFirst().map(FeedbackNotification::filesNote);
        assertThat(note).isPresent().contains("2 files withheld (failed scan)");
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
                throw new RuntimeException("cannot decode");
            }
            return new AcceptedFile(file.index(), file.kind(), file.bytes());
        }
    }

    private static class SwapSanitizer implements FileSanitizer {
        @Override
        public String name() {
            return "swap";
        }

        @Override
        public AcceptedFile sanitize(AcceptedFile file, FeedbackLimits limits) {
            return new AcceptedFile(file.index(), FileKind.GIF, Samples.of(FileKind.GIF));
        }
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
}
