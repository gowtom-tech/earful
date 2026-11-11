package dev.earful;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Takes a report through the contract's order (docs/contract.md, "What happens on 202"): honeypot,
 * validation, human check, sanitizers and scanner, files stored, report stored, then notifications
 * dispatched. Thread-safe; build one per endpoint.
 */
public final class FeedbackService {
    private FeedbackService(Builder builder) {
        throw new UnsupportedOperationException("not implemented yet: " + builder.store);
    }

    /** A builder for a service storing reports in {@code store}. */
    public static Builder builder(FeedbackStore store) {
        return new Builder(store);
    }

    /**
     * Validates, stores and notifies. Throws only when the report itself could not be stored (the
     * endpoint answers 500).
     */
    public SubmitResult submit(RawSubmission raw, SubmissionContext context) {
        throw new UnsupportedOperationException("not implemented yet");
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
        boolean dangerouslyFailOpenOnScanError;
        @Nullable ChallengeVerifier challenge;
        Duration notifyTimeout = Duration.ofSeconds(30);
        Clock clock = Clock.systemUTC();
        System.Logger logger = System.getLogger("dev.earful");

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

        /** Keep files the scanner could not scan (never infected ones). Dangerous. */
        public Builder dangerouslyFailOpenOnScanError(boolean value) {
            this.dangerouslyFailOpenOnScanError = value;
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
            return new FeedbackService(this);
        }
    }
}
