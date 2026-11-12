package dev.earful.contracthost;

import dev.earful.AcceptedFile;
import dev.earful.AttachmentOptions;
import dev.earful.FeedbackNotification;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackService;
import dev.earful.FileScanner;
import dev.earful.FileStore;
import dev.earful.NotificationDispatcher;
import dev.earful.NotificationText;
import dev.earful.Notifier;
import dev.earful.RateLimiter;
import dev.earful.StoredFile;
import dev.earful.TokenBucketRateLimiter;
import dev.earful.servlet.FeedbackServlet;
import dev.earful.servlet.TriageServlet;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MemoryFileStore;
import dev.earful.testing.RecordingNotifier;
import java.time.Clock;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.UnaryOperator;
import org.jspecify.annotations.Nullable;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.web.servlet.ServletRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Mounts {@link FeedbackServlet} the ways the contract suite expects (docs/contract.md, "The
 * contract host"), over one in-memory store, file store and recording notifier, and adds the two
 * inspection routes. {@code java/run-contract.sh} starts it and runs the suite.
 */
@SpringBootApplication
@RestController
public class ContractHost {
    private final MemoryFeedbackStore store = new MemoryFeedbackStore();
    private final MemoryFileStore files = new MemoryFileStore();
    private final RecordingNotifier recorder = new RecordingNotifier();

    /** The 2-request limiter of /feedback-limited, replaced on reset. */
    private final AtomicReference<RateLimiter> limited = new AtomicReference<>(twoRequests());

    /** Starts the host; pass {@code --server.port=5399}. */
    public static void main(String[] args) {
        SpringApplication.run(ContractHost.class, args);
    }

    private static RateLimiter twoRequests() {
        return new TokenBucketRateLimiter(2, 0, 10_000, Clock.systemUTC());
    }

    private FeedbackService.Builder service() {
        return FeedbackService.builder(store)
                .files(files)
                .notifiers(List.of(recorder))
                .dispatcher(NotificationDispatcher.INLINE);
    }

    private ServletRegistrationBean<FeedbackServlet> mount(
            String path,
            UnaryOperator<FeedbackService.Builder> configure,
            @Nullable RateLimiter limiter) {
        RateLimiter generous = new TokenBucketRateLimiter(10_000, 1000, 10_000, Clock.systemUTC());
        FeedbackServlet servlet =
                FeedbackServlet.builder(configure.apply(service()).build())
                        .rateLimiter(limiter == null ? generous : limiter)
                        .build();
        ServletRegistrationBean<FeedbackServlet> bean =
                new ServletRegistrationBean<>(servlet, path);
        bean.setName(path);
        return bean;
    }

    @Bean
    ServletRegistrationBean<FeedbackServlet> feedback() {
        return mount("/feedback", b -> b, null);
    }

    @Bean
    ServletRegistrationBean<FeedbackServlet> feedbackLimited() {
        RateLimiter delegating = key -> limited.get().take(key);
        return mount("/feedback-limited", b -> b, delegating);
    }

    @Bean
    ServletRegistrationBean<FeedbackServlet> feedbackFailingFiles() {
        FileStore failing =
                (UUID id, List<AcceptedFile> accepted) -> {
                    throw new IllegalStateException("file store down (contract host)");
                };
        return mount("/feedback-failing-files", b -> b.files(failing), null);
    }

    @Bean
    ServletRegistrationBean<FeedbackServlet> feedbackFailingNotifier() {
        Notifier failing =
                new Notifier() {
                    @Override
                    public String name() {
                        return "failing";
                    }

                    @Override
                    public void send(FeedbackNotification notification) {
                        throw new IllegalStateException("notifier down (contract host)");
                    }
                };
        return mount("/feedback-failing-notifier", b -> b.notifiers(List.of(failing)), null);
    }

    @Bean
    ServletRegistrationBean<FeedbackServlet> feedbackInfected() {
        FileScanner infected =
                new FileScanner() {
                    @Override
                    public String name() {
                        return "fixed";
                    }

                    @Override
                    public Verdict scan(AcceptedFile file) {
                        return new Verdict(Status.INFECTED, "Contract-Test");
                    }
                };
        return mount(
                "/feedback-infected",
                b -> b.scanner(infected).attachments(AttachmentOptions.DEFAULT),
                null);
    }

    @Bean
    ServletRegistrationBean<FeedbackServlet> feedbackChallenged() {
        return mount(
                "/feedback-challenged",
                b -> b.challenge((token, ip) -> "pass".equals(token)),
                null);
    }

    /** The triage API over the same store and files, with the one token the suite uses. */
    @Bean
    ServletRegistrationBean<TriageServlet> triage() {
        TriageServlet servlet =
                TriageServlet.builder(store).files(files).token("contract-token").build();
        ServletRegistrationBean<TriageServlet> bean =
                new ServletRegistrationBean<>(servlet, "/triage/*");
        bean.setName("triage");
        return bean;
    }

    /** Forgets everything and resets the rate limits. */
    @PostMapping("/__contract/reset")
    ResponseEntity<Void> reset() {
        store.reports.clear();
        files.files.clear();
        recorder.notifications.clear();
        limited.set(twoRequests());
        return ResponseEntity.noContent().build();
    }

    /** The stored report and the notifications sent about it; 404 when unknown. */
    @GetMapping("/__contract/reports/{id}")
    ResponseEntity<Map<String, Object>> report(@PathVariable String id) {
        FeedbackReport report;
        try {
            report = store.reports.get(UUID.fromString(id));
        } catch (IllegalArgumentException e) {
            report = null;
        }
        if (report == null) {
            return ResponseEntity.notFound().build();
        }
        UUID reportId = report.id();
        List<Map<String, Object>> notifications =
                recorder.notifications.stream()
                        .filter(n -> n.reportId().equals(reportId))
                        .map(ContractHost::notification)
                        .toList();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("report", report(report));
        body.put("notifications", notifications);
        return ResponseEntity.ok(body);
    }

    private static Map<String, @Nullable Object> report(FeedbackReport r) {
        Map<String, @Nullable Object> out = new LinkedHashMap<>();
        out.put("id", r.id().toString());
        out.put("category", r.category());
        out.put("message", r.message());
        out.put("contactEmail", r.contactEmail());
        out.put("page", r.page());
        out.put("reporterId", r.reporterId());
        out.put("userAgent", r.userAgent());
        out.put("files", r.files().stream().map(ContractHost::file).toList());
        out.put("status", r.status());
        out.put("createdAt", r.createdAt().toString());
        out.put("resolvedAt", r.resolvedAt() == null ? null : r.resolvedAt().toString());
        out.put("resolution", r.resolution());
        return out;
    }

    private static Map<String, Object> file(StoredFile f) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("key", f.key());
        m.put("contentType", f.contentType());
        m.put("size", f.size());
        return m;
    }

    private static Map<String, @Nullable Object> notification(FeedbackNotification n) {
        Map<String, @Nullable Object> out = new LinkedHashMap<>();
        out.put("title", n.title());
        out.put("text", NotificationText.render(n));
        out.put("replyPossible", n.replyPossible());
        out.put(
                "files",
                n.files().stream()
                        .map(
                                f -> {
                                    Map<String, Object> m = new LinkedHashMap<>();
                                    m.put("name", f.name());
                                    m.put("contentType", f.contentType());
                                    m.put("size", f.bytes().length);
                                    return m;
                                }));
        out.put("filesNote", n.filesNote());
        return out;
    }
}
