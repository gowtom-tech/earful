package dev.earful;

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.context.Context;
import java.time.Clock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.jspecify.annotations.Nullable;

/**
 * Takes a report through the contract's order (docs/contract.md, "What happens on 202"): honeypot,
 * validation, human check, sanitizers and scanner, files stored, report stored, then notifications
 * dispatched. Thread-safe; build one per endpoint.
 */
public final class FeedbackService {
    private static final int MAX_USER_AGENT = 300;

    private final FeedbackStore store;
    private final @Nullable FileStore files;
    private final List<Notifier> notifiers;
    private final NotificationDispatcher dispatcher;
    private final @Nullable String appName;
    private final FeedbackLimits limits;
    private final Map<String, String> messages;
    private final AttachmentOptions attachments;
    private final List<FileSanitizer> sanitizers;
    private final @Nullable FileScanner scanner;
    private final @Nullable ChallengeVerifier challenge;
    private final Duration notifyTimeout;

    /**
     * Sends that timed out but whose notifier ignored the interrupt and is still running. Each
     * holds its notification (files included) in memory, so its notifier is skipped until the send
     * ends: a stuck notifier holds one notification, not one per report.
     */
    private final Map<Notifier, Thread> stuck =
            java.util.Collections.synchronizedMap(new java.util.IdentityHashMap<>());

    private final Clock clock;
    private final System.Logger logger;
    private final Telemetry telemetry;

    /** The files that made it through the sanitizers and the scanner, and how many did not. */
    private record Processed(List<AcceptedFile> kept, int failedScan, int notSanitized) {}

    /** What the file store kept, and whether storing them failed. */
    private record Stored(List<StoredFile> files, boolean lost) {}

    private FeedbackService(Builder builder) {
        this.store = builder.store;
        this.files = builder.files;
        this.notifiers = builder.notifiers;
        this.dispatcher = builder.dispatcher != null ? builder.dispatcher : new NotificationQueue();
        this.appName = builder.appName;
        this.limits = builder.limits;
        this.messages = builder.messages;
        this.attachments = builder.attachments;
        this.sanitizers = builder.sanitizers;
        this.scanner = builder.scanner;
        this.challenge = builder.challenge;
        this.notifyTimeout = builder.notifyTimeout;
        this.clock = builder.clock;
        this.logger = builder.logger;
        this.telemetry = new Telemetry(builder.openTelemetry);
        AttachmentWarnings.log(attachments, logger);
    }

    /** The limits in force. */
    public FeedbackLimits limits() {
        return limits;
    }

    /** A message by key, with any host override, filled in. */
    public String say(String key) {
        return FeedbackMessages.say(key, limits, messages);
    }

    /**
     * Validates, stores and notifies. Throws only when the report itself could not be stored (the
     * endpoint answers 500).
     */
    public SubmitResult submit(RawSubmission raw, SubmissionContext context) {
        // Before anything is stored: a null found later would leave files without a report.
        java.util.Objects.requireNonNull(raw, "raw");
        java.util.Objects.requireNonNull(context, "context (SubmissionContext.ANONYMOUS for none)");
        // One span per report (docs/telemetry.md), current while it runs: the steps below are its
        // children, and the report's events carry its trace.
        Span span = telemetry.start("earful.report.submit");
        try {
            return Context.current()
                    .with(span)
                    .wrapSupplier(() -> screen(raw, context, span))
                    .get();
        } finally {
            span.end();
        }
    }

    /** The honeypot, validation and the human check; then the report is taken in. */
    private SubmitResult screen(RawSubmission raw, SubmissionContext context, Span span) {
        // The honeypot: a field people never see. Filled, it is a bot: it gets the usual answer
        // (so it learns nothing), and nothing is stored, notified or published.
        if (raw.website() != null && !VisitorText.isBlank(raw.website())) {
            record(span, Telemetry.categoryDimension(raw.category()), "spam");
            return new SubmitResult.Accepted(UUID.randomUUID());
        }
        ValidationOutcome outcome = FeedbackValidator.validate(raw, limits, messages, attachments);
        ValidSubmission checked = outcome.value();
        if (checked == null) {
            // A refusal is the visitor's mistake, not an error; any other category is unknown.
            record(span, Telemetry.categoryDimension(raw.category()), "refused");
            return new SubmitResult.Invalid(outcome.errors());
        }
        // After validation, so only an otherwise acceptable report costs a call to the verifier.
        if (!passesChallenge(raw, context)) {
            record(span, checked.category(), "refused");
            return new SubmitResult.Invalid(
                    Map.of("challenge", List.of(say(MessageKeys.CHALLENGE_FAILED))));
        }
        return accept(checked, context, span);
    }

    /** Sanitized, scanned, stored and notified. */
    private SubmitResult accept(ValidSubmission checked, SubmissionContext context, Span span) {
        UUID id = UUID.randomUUID();
        span.setAttribute("earful.report.id", id.toString());
        span.setAttribute("earful.report.short_ref", id.toString().substring(0, 8));
        span.setAttribute("earful.report.category", checked.category());
        if (checked.page() != null) {
            span.setAttribute("url.path", checked.page());
        }
        Processed processed = process(id, checked.files());
        span.setAttribute("earful.report.files", (long) processed.kept().size());
        Stored stored = storeFiles(id, processed.kept());
        FeedbackReport report = report(id, checked, context, stored.files());
        saveReport(report, processed.kept(), span);
        record(span, report.category(), "accepted");
        notifyAbout(report, context, processed, stored.lost());
        return new SubmitResult.Accepted(id);
    }

    /** The outcome on the report's span and in {@code earful.reports}. */
    private void record(Span span, String category, String outcome) {
        span.setAttribute(Telemetry.CATEGORY, category);
        span.setAttribute(Telemetry.OUTCOME, outcome);
        telemetry.countReport(category, outcome);
    }

    /**
     * The human check, when configured: a missing token, a refusal or a failing verifier refuses.
     */
    private boolean passesChallenge(RawSubmission raw, SubmissionContext context) {
        if (challenge == null) {
            return true;
        }
        String token =
                raw.challengeToken() == null ? "" : VisitorText.trimSpace(raw.challengeToken());
        if (token.isEmpty()) {
            return false;
        }
        try {
            return challenge.verify(token, context.remoteIp());
        } catch (Exception e) {
            logger.log(
                    System.Logger.Level.WARNING,
                    "The human-check verifier failed; refusing the report",
                    e);
            return false;
        }
    }

    /** Sanitizers, then the scanner, in the span {@code earful.attachments.process}. */
    private Processed process(UUID id, List<AcceptedFile> accepted) {
        return telemetry.inSpan(
                "earful.attachments.process",
                step -> {
                    Processed processed = sanitizeAndScan(id, accepted);
                    step.setAttribute("earful.attachments.kept", (long) processed.kept().size());
                    return processed;
                });
    }

    /** Sanitizers, then the scanner: a file that fails either is withheld, never stored or sent. */
    private Processed sanitizeAndScan(UUID id, List<AcceptedFile> accepted) {
        List<AcceptedFile> kept = new ArrayList<>(accepted.size());
        int failedScan = 0;
        int notSanitized = 0;
        for (AcceptedFile file : accepted) {
            AcceptedFile sanitized = sanitize(file);
            if (sanitized == null) {
                notSanitized++;
            } else if (passesScan(id, sanitized)) {
                kept.add(sanitized);
            } else {
                failedScan++;
            }
        }
        return new Processed(List.copyOf(kept), failedScan, notSanitized);
    }

    /** The file after every sanitizer, or null when one failed or returned another kind of file. */
    private @Nullable AcceptedFile sanitize(AcceptedFile original) {
        AcceptedFile file = original;
        for (FileSanitizer sanitizer : sanitizers) {
            try {
                byte[] output = sanitizer.sanitize(file, limits).bytes();
                FileKind kind = FileSniffer.sniff(output).orElse(null);
                if (kind != original.kind()) {
                    throw new IllegalStateException(
                            "returned a "
                                    + (kind == null ? "unknown" : kind)
                                    + " file for a "
                                    + original.kind());
                }
                file = new AcceptedFile(original.index(), original.kind(), output);
            } catch (Exception e) {
                logger.log(
                        System.Logger.Level.ERROR,
                        "sanitizer \""
                                + sanitizer.name()
                                + "\" failed; withholding file "
                                + (original.index() + 1),
                        e);
                return null;
            }
        }
        return file;
    }

    /**
     * The scanner's verdict, or an error when it throws or takes longer than the scan timeout. The
     * scan runs on its own virtual thread so that a stalled scanner (a ClamAV that never answers)
     * cannot hold the request; it is interrupted and abandoned at the timeout.
     */
    private FileScanner.Verdict scanWithin(FileScanner current, AcceptedFile file) {
        FutureTask<FileScanner.Verdict> scan = new FutureTask<>(() -> current.scan(file));
        Thread.ofVirtual().name("earful-scan").start(scan);
        Duration timeout = attachments.scanTimeout();
        try {
            return scan.get(timeout.toNanos(), TimeUnit.NANOSECONDS);
        } catch (TimeoutException e) {
            scan.cancel(true);
            return new FileScanner.Verdict(
                    FileScanner.Status.ERROR, "timed out after " + timeout.toMillis() + " ms");
        } catch (ExecutionException e) {
            return new FileScanner.Verdict(FileScanner.Status.ERROR, String.valueOf(e.getCause()));
        } catch (InterruptedException e) {
            scan.cancel(true);
            Thread.currentThread().interrupt();
            return new FileScanner.Verdict(FileScanner.Status.ERROR, "interrupted");
        }
    }

    /**
     * Whether the scanner lets the file through; one it cannot scan is withheld unless failing
     * open.
     */
    private boolean passesScan(UUID id, AcceptedFile file) {
        FileScanner current = scanner;
        if (current == null) {
            return true;
        }
        FileScanner.Verdict verdict = scanWithin(current, file);
        String where = "report " + id + ", file " + (file.index() + 1);
        return switch (verdict.status()) {
            case CLEAN -> true;
            case INFECTED -> {
                logger.log(
                        System.Logger.Level.ERROR,
                        "scanner \""
                                + current.name()
                                + "\" found "
                                + verdict.detail()
                                + " ("
                                + where
                                + "); withholding the file");
                yield false;
            }
            case ERROR -> {
                boolean keep = attachments.dangerouslyFailOpenOnScanError();
                String action =
                        keep
                                ? "keeping the file unscanned (dangerouslyFailOpenOnScanError)"
                                : "withholding the file";
                logger.log(
                        System.Logger.Level.ERROR,
                        "could not scan " + where + " (" + verdict.detail() + "); " + action);
                yield keep;
            }
        };
    }

    /**
     * Stores the kept files. The report matters more than its pictures: a failure keeps the report.
     */
    private Stored storeFiles(UUID id, List<AcceptedFile> kept) {
        if (kept.isEmpty()) {
            return new Stored(List.of(), false);
        }
        return telemetry.inSpan("earful.files.save", step -> saveFiles(id, kept, step));
    }

    /** Saves the files; a failure marks {@code step} and keeps the report without them. */
    private Stored saveFiles(UUID id, List<AcceptedFile> kept, Span step) {
        if (files == null) {
            Telemetry.fail(step, "No file store is configured.");
            return new Stored(List.of(), true);
        }
        List<StoredFile> saved = null;
        try {
            saved = files.save(id, kept);
            return new Stored(saved, false);
        } catch (Exception e) { // checked ones too: a Kotlin or Lombok store can throw them
            Telemetry.fail(step, e);
            logger.log(
                    System.Logger.Level.WARNING,
                    "Feedback files could not be stored; keeping report " + id + " without them",
                    e);
            return new Stored(List.of(), true);
        } finally {
            // A store that failed partway (with anything, an Error included) may have kept some:
            // none may outlive the report's record of them.
            if (saved == null) {
                removeFiles(id, kept);
            }
        }
    }

    private FeedbackReport report(
            UUID id, ValidSubmission checked, SubmissionContext context, List<StoredFile> stored) {
        String userAgent = context.userAgent();
        if (userAgent != null && userAgent.length() > MAX_USER_AGENT) {
            userAgent = userAgent.substring(0, MAX_USER_AGENT);
        }
        return new FeedbackReport(
                id,
                checked.category(),
                checked.message(),
                checked.contactEmail(),
                checked.page(),
                context.reporterId(),
                userAgent == null || userAgent.isEmpty() ? null : userAgent,
                stored,
                FeedbackStatus.NEW,
                clock.instant(),
                null,
                null);
    }

    /**
     * Stored first: if this throws, nobody is told about a report that was not kept, and its files
     * go.
     */
    private void saveReport(FeedbackReport report, List<AcceptedFile> kept, Span span) {
        boolean saved = false;
        try {
            telemetry.inSpan(
                    "earful.store.save",
                    step -> {
                        store.save(report);
                        return report;
                    });
            saved = true;
        } finally {
            // Whatever stopped it (a checked exception or an Error included), its files go.
            if (!saved) {
                Telemetry.fail(span, "the report could not be stored");
                if (!report.files().isEmpty()) {
                    removeFiles(report.id(), kept);
                }
            }
        }
    }

    /**
     * Deletes whatever a report's files may have left in the store. The keys are fixed by the
     * contract ({reportId}/{n}.{ext}), so they are known even when save failed partway. Best
     * effort: a failure here is logged and never replaces the error that caused it.
     */
    private void removeFiles(UUID id, List<AcceptedFile> kept) {
        FileStore current = files;
        if (current == null || kept.isEmpty()) {
            return;
        }
        List<String> keys = new ArrayList<>(kept.size());
        for (int i = 0; i < kept.size(); i++) {
            keys.add(id + "/" + (i + 1) + "." + kept.get(i).extension());
        }
        try {
            current.delete(keys);
        } catch (UnsupportedOperationException e) {
            logger.log(
                    System.Logger.Level.DEBUG,
                    "This file store cannot delete; nothing to clean up with (" + id + ")");
        } catch (Exception e) {
            logger.log(
                    System.Logger.Level.WARNING,
                    "Feedback files could not be cleaned up (" + id + ")",
                    e);
        }
    }

    /** Dispatched after the report is stored; a failing dispatcher never changes the answer. */
    private void notifyAbout(
            FeedbackReport report,
            SubmissionContext context,
            Processed processed,
            boolean filesLost) {
        if (notifiers.isEmpty()) {
            return;
        }
        FeedbackNotification notification = notification(report, context, processed, filesLost);
        // A queue delivers later, on its own thread: each notifier's span keeps this report's span
        // as its parent.
        Context parent = Context.current();
        try {
            dispatcher.dispatch(notification, n -> deliver(n, parent));
        } catch (RuntimeException e) {
            logger.log(
                    System.Logger.Level.WARNING,
                    "Feedback notification could not be dispatched (" + report.id() + ")",
                    e);
        }
    }

    private FeedbackNotification notification(
            FeedbackReport report,
            SubmissionContext context,
            Processed processed,
            boolean filesLost) {
        List<AcceptedFile> kept = processed.kept();
        // Our own names (1.png, 2.webm), never the visitor's. Sent even when storing failed: the
        // bytes are in hand, and the notification is then their only copy.
        List<NotificationFile> attached = new ArrayList<>(kept.size());
        int videos = 0;
        for (int i = 0; i < kept.size(); i++) {
            AcceptedFile file = kept.get(i);
            attached.add(
                    new NotificationFile(
                            (i + 1) + "." + file.extension(),
                            file.contentType(),
                            file.bytes(),
                            file.isImage()));
            videos += file.isImage() ? 0 : 1;
        }
        String note =
                NotificationText.filesNote(
                        kept.size() - videos,
                        videos,
                        filesLost,
                        processed.failedScan(),
                        processed.notSanitized());
        return new FeedbackNotification(
                report.id(),
                NotificationText.title(appName, report.category()),
                report.category(),
                report.message(),
                report.page(),
                report.contactEmail() != null,
                context.reporterLabel(),
                report.createdAt(),
                attached,
                note);
    }

    /** Each notifier in turn, each bounded by notifyTimeout; one failing never stops the others. */
    private void deliver(FeedbackNotification notification, Context parent) {
        for (Notifier notifier : notifiers) {
            sendOne(notifier, notification, parent);
        }
    }

    /** One notifier, in its span {@code earful.notify} and counted in earful.notifications. */
    private void sendOne(Notifier notifier, FeedbackNotification notification, Context parent) {
        Span span = telemetry.start("earful.notify", SpanKind.INTERNAL, parent);
        span.setAttribute(Telemetry.NOTIFIER, notifier.name());
        try {
            String failure = send(notifier, notification, parent.with(span));
            if (failure == null) {
                telemetry.countNotification(notifier.name(), "sent");
            } else {
                Telemetry.fail(span, failure);
                telemetry.countNotification(notifier.name(), "failed");
            }
        } finally {
            span.end();
        }
    }

    /** Sends on a thread of its own, in {@code context}; why it failed, or null when sent. */
    private @Nullable String send(
            Notifier notifier, FeedbackNotification notification, Context context) {
        Thread earlier = stuck.get(notifier);
        if (earlier != null && earlier.isAlive()) {
            logger.log(
                    System.Logger.Level.WARNING,
                    "Feedback notifier "
                            + notifier.name()
                            + " is still stuck on an earlier report; skipped ("
                            + notification.reportId()
                            + ")");
            return "still stuck on an earlier report";
        }
        stuck.remove(notifier);
        FutureTask<@Nullable Void> task =
                new FutureTask<>(
                        context.wrap(
                                () -> {
                                    notifier.send(notification);
                                    return null;
                                }));
        // The thread, not the task, says whether it ended: a cancelled task reports done while a
        // notifier that ignores the interrupt is still running and holding the notification.
        Thread thread = Thread.ofVirtual().name("earful-notify-" + notifier.name()).start(task);
        try {
            task.get(notifyTimeout.toMillis(), TimeUnit.MILLISECONDS);
            return null;
        } catch (TimeoutException e) {
            task.cancel(true);
            stuck.put(notifier, thread);
            logger.log(
                    System.Logger.Level.WARNING,
                    "Feedback notifier "
                            + notifier.name()
                            + " timed out after "
                            + notifyTimeout
                            + " ("
                            + notification.reportId()
                            + ")");
            return "timed out after " + notifyTimeout;
        } catch (ExecutionException e) {
            Throwable cause = e.getCause() != null ? e.getCause() : e;
            logger.log(
                    System.Logger.Level.WARNING,
                    "Feedback notifier "
                            + notifier.name()
                            + " failed ("
                            + notification.reportId()
                            + ")",
                    cause);
            return Telemetry.describe(cause);
        } catch (InterruptedException e) {
            task.cancel(true);
            Thread.currentThread().interrupt();
            return "interrupted";
        }
    }

    /** A builder for a service storing reports in {@code store}. */
    public static Builder builder(FeedbackStore store) {
        return new Builder(store);
    }

    /** Builds a {@link FeedbackService}. Everything but the store is optional. */
    public static final class Builder {
        final FeedbackStore store;
        @Nullable FileStore files;
        List<Notifier> notifiers = List.of();
        @Nullable NotificationDispatcher dispatcher;
        @Nullable String appName;
        FeedbackLimits limits = FeedbackLimits.DEFAULT;
        Map<String, String> messages = Map.of();
        AttachmentOptions attachments = AttachmentOptions.DEFAULT;
        List<FileSanitizer> sanitizers = List.of();
        @Nullable FileScanner scanner;
        @Nullable ChallengeVerifier challenge;
        Duration notifyTimeout = Duration.ofSeconds(30);
        Clock clock = Clock.systemUTC();
        System.Logger logger = System.getLogger("dev.earful");
        @Nullable OpenTelemetry openTelemetry;

        Builder(FeedbackStore store) {
            this.store = store;
        }

        /**
         * Where files go. Without one, a report with files is kept and says they could not be
         * stored.
         */
        public Builder files(FileStore files) {
            this.files = files;
            return this;
        }

        /** Who is told about each report. */
        public Builder notifiers(List<Notifier> notifiers) {
            this.notifiers = List.copyOf(notifiers);
            return this;
        }

        /**
         * Where its spans and metrics go (docs/telemetry.md); without one, {@code
         * GlobalOpenTelemetry} as it is at each report, a no-op until the application registers an
         * SDK.
         */
        public Builder openTelemetry(OpenTelemetry openTelemetry) {
            this.openTelemetry = openTelemetry;
            return this;
        }

        /** When notifications go out; a background {@link NotificationQueue} by default. */
        public Builder dispatcher(NotificationDispatcher dispatcher) {
            this.dispatcher = dispatcher;
            return this;
        }

        /** Shown in notification titles: "Acme feedback: bug". */
        public Builder appName(@Nullable String appName) {
            this.appName = appName;
            return this;
        }

        /** The limits in force. */
        public Builder limits(FeedbackLimits limits) {
            this.limits = limits;
            return this;
        }

        /** Replacement messages by key, e.g. translations. */
        public Builder messages(Map<String, String> messages) {
            this.messages = Map.copyOf(messages);
            return this;
        }

        /** How attachments are checked. */
        public Builder attachments(AttachmentOptions attachments) {
            this.attachments = attachments;
            return this;
        }

        /** Extra sanitizers, run in order after the structural one. */
        public Builder sanitizers(List<FileSanitizer> sanitizers) {
            this.sanitizers = List.copyOf(sanitizers);
            return this;
        }

        /** A virus scanner, run last on what will be stored. */
        public Builder scanner(FileScanner scanner) {
            this.scanner = scanner;
            return this;
        }

        /** A human check; when set, every report needs a token it accepts. */
        public Builder challenge(ChallengeVerifier challenge) {
            this.challenge = challenge;
            return this;
        }

        /** How long one notifier may take. */
        public Builder notifyTimeout(Duration notifyTimeout) {
            this.notifyTimeout = notifyTimeout;
            return this;
        }

        /** The clock for {@code createdAt}. */
        public Builder clock(Clock clock) {
            this.clock = clock;
            return this;
        }

        /**
         * Where it logs (System.Logger "dev.earful" by default); never the visitor's text or email.
         */
        public Builder logger(System.Logger logger) {
            this.logger = logger;
            return this;
        }

        /**
         * The service. Refuses settings that contradict each other: sanitizers with
         * dangerouslyKeepOriginalFiles (they would never run) or with
         * dangerouslySkipDimensionLimits (the limits protect their decoders), and
         * dangerouslyFailOpenOnScanError without a scanner.
         *
         * @throws IllegalStateException for such a combination
         */
        public FeedbackService build() {
            if (!sanitizers.isEmpty() && attachments.dangerouslyKeepOriginalFiles()) {
                throw new IllegalStateException(
                        "earful: sanitizers with dangerouslyKeepOriginalFiles would never run. Remove one of them.");
            }
            if (!sanitizers.isEmpty() && attachments.dangerouslySkipDimensionLimits()) {
                throw new IllegalStateException(
                        "earful: sanitizers with dangerouslySkipDimensionLimits risk decompression bombs. Remove one of them.");
            }
            if (attachments.dangerouslyFailOpenOnScanError() && scanner == null) {
                throw new IllegalStateException(
                        "earful: dangerouslyFailOpenOnScanError needs a scanner; none is configured.");
            }

            return new FeedbackService(this);
        }
    }
}
