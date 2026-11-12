package dev.earful;

import static dev.earful.testing.TelemetryCapture.attribute;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.testing.MemoryDelivery;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MemoryFileStore;
import dev.earful.testing.RecordingNotifier;
import dev.earful.testing.RecordingPublisher;
import dev.earful.testing.TelemetryCapture;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Context;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * The service's spans and counters (docs/telemetry.md), read back from an SDK of the test's own:
 * the same names, attributes, statuses and cardinality guards as TypeScript and .NET, and never the
 * reply email or the visitor's words.
 */
class FeedbackServiceTelemetryTest {
    private static final List<String> STEPS =
            List.of(
                    "earful.attachments.process",
                    "earful.files.save",
                    "earful.store.save",
                    "earful.notify");

    private final TelemetryCapture telemetry = new TelemetryCapture();
    private final MemoryFeedbackStore store = new MemoryFeedbackStore();

    @AfterEach
    void close() {
        telemetry.close();
    }

    private FeedbackService.Builder service(Notifier... notifiers) {
        return FeedbackService.builder(store)
                .files(new MemoryFileStore())
                .notifiers(
                        notifiers.length > 0
                                ? List.of(notifiers)
                                : List.of(new RecordingNotifier()))
                .dispatcher(NotificationDispatcher.INLINE)
                .openTelemetry(telemetry.sdk);
    }

    private static RawSubmission report(
            @Nullable String category, @Nullable String message, List<byte[]> files) {
        return new RawSubmission(
                category, message, "me@example.com", "/checkout?step=2", files, null, null);
    }

    private static UUID accepted(SubmitResult result) {
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        return ((SubmitResult.Accepted) result).id();
    }

    private static Map<String, String> reports(String category, String outcome) {
        return Map.of("earful.report.category", category, "earful.report.outcome", outcome);
    }

    @Test
    void a_report_is_one_span_with_a_child_per_step() {
        UUID id =
                accepted(
                        service()
                                .build()
                                .submit(
                                        report(
                                                "bug",
                                                "Checkout fails",
                                                List.of(Samples.of(FileKind.PNG))),
                                        SubmissionContext.ANONYMOUS));

        SpanData root = telemetry.span("earful.report.submit");
        assertThat(root.getKind()).isEqualTo(SpanKind.INTERNAL);
        assertThat(attribute(root, "earful.report.id")).isEqualTo(id.toString());
        assertThat(attribute(root, "earful.report.short_ref"))
                .isEqualTo(id.toString().substring(0, 8));
        assertThat(attribute(root, "earful.report.category")).isEqualTo("bug");
        assertThat(attribute(root, "url.path")).isEqualTo("/checkout");
        assertThat(attribute(root, "earful.report.outcome")).isEqualTo("accepted");
        assertThat(root.getAttributes().get(AttributeKey.longKey("earful.report.files")))
                .isEqualTo(1L);
        assertThat(root.getStatus().getStatusCode()).isEqualTo(StatusCode.UNSET);
        for (String step : STEPS) {
            SpanData span = telemetry.span(step);
            assertThat(span.getParentSpanId()).as(step).isEqualTo(root.getSpanId());
            assertThat(span.getKind()).as(step).isEqualTo(SpanKind.INTERNAL);
        }
        assertThat(
                        telemetry
                                .span("earful.attachments.process")
                                .getAttributes()
                                .get(AttributeKey.longKey("earful.attachments.kept")))
                .isEqualTo(1L);
        assertThat(attribute(telemetry.span("earful.notify"), "earful.notifier"))
                .isEqualTo("recording");
        for (SpanData span : telemetry.spans()) {
            span.getAttributes()
                    .forEach(
                            (key, value) ->
                                    assertThat(String.valueOf(value))
                                            .doesNotContain("me@example.com")
                                            .doesNotContain("Checkout fails"));
        }
        assertThat(telemetry.count("earful.reports", reports("bug", "accepted"))).isEqualTo(1);
    }

    @Test
    void each_step_span_ends_before_the_next_starts() {
        service()
                .build()
                .submit(
                        report("bug", "m", List.of(Samples.of(FileKind.PNG))),
                        SubmissionContext.ANONYMOUS);

        for (int i = 1; i < STEPS.size(); i++) {
            SpanData before = telemetry.span(STEPS.get(i - 1));
            SpanData after = telemetry.span(STEPS.get(i));
            assertThat(before.getEndEpochNanos()).isLessThanOrEqualTo(after.getStartEpochNanos());
        }
    }

    @Test
    void the_report_span_is_a_child_of_the_request_that_submitted_it() {
        Span request =
                telemetry.sdk.getTracer("test").spanBuilder("POST /api/feedback").startSpan();
        Context.current()
                .with(request)
                .wrap(
                        (Runnable)
                                () ->
                                        service()
                                                .build()
                                                .submit(
                                                        report("idea", "m", List.of()),
                                                        SubmissionContext.ANONYMOUS))
                .run();
        request.end();

        SpanData root = telemetry.span("earful.report.submit");
        assertThat(root.getTraceId()).isEqualTo(request.getSpanContext().getTraceId());
        assertThat(root.getParentSpanId()).isEqualTo(request.getSpanContext().getSpanId());
    }

    @Test
    void a_refused_report_is_refused_not_an_error_and_its_category_a_known_one_or_unknown() {
        FeedbackService service = service().build();

        service.submit(report("bug", "", List.of()), SubmissionContext.ANONYMOUS);
        service.submit(
                report("spam-" + UUID.randomUUID(), "", List.of()), SubmissionContext.ANONYMOUS);
        service.submit(report(null, "", List.of()), SubmissionContext.ANONYMOUS);

        List<SpanData> spans = telemetry.spans("earful.report.submit");
        assertThat(spans).hasSize(3);
        for (SpanData span : spans) {
            assertThat(attribute(span, "earful.report.outcome")).isEqualTo("refused");
            assertThat(span.getStatus().getStatusCode()).isNotEqualTo(StatusCode.ERROR);
        }
        assertThat(spans)
                .extracting(s -> attribute(s, "earful.report.category"))
                .containsExactly("bug", "unknown", "unknown");
        assertThat(telemetry.count("earful.reports", reports("bug", "refused"))).isEqualTo(1);
        assertThat(telemetry.count("earful.reports", reports("unknown", "refused"))).isEqualTo(2);
        assertThat(telemetry.points("earful.reports"))
                .extracting(p -> p.get("earful.report.category"))
                .allMatch(Set.of("bug", "idea", "other", "unknown")::contains);
    }

    @Test
    void a_filled_honeypot_is_counted_as_spam_and_nothing_else_happens() {
        service()
                .build()
                .submit(
                        new RawSubmission(
                                "BUG!", "buy now", null, null, List.of(), "http://spam", null),
                        SubmissionContext.ANONYMOUS);

        SpanData root = telemetry.span("earful.report.submit");
        assertThat(attribute(root, "earful.report.outcome")).isEqualTo("spam");
        assertThat(attribute(root, "earful.report.category")).isEqualTo("unknown");
        assertThat(telemetry.spans()).hasSize(1);
        assertThat(telemetry.count("earful.reports", reports("unknown", "spam"))).isEqualTo(1);
    }

    @Test
    void a_failed_human_check_is_counted_as_refused() {
        service()
                .challenge((token, ip) -> false)
                .build()
                .submit(
                        new RawSubmission("idea", "m", null, null, List.of(), null, "token"),
                        SubmissionContext.ANONYMOUS);

        assertThat(attribute(telemetry.span("earful.report.submit"), "earful.report.outcome"))
                .isEqualTo("refused");
        assertThat(telemetry.count("earful.reports", reports("idea", "refused"))).isEqualTo(1);
    }

    @Test
    void counts_notifications_by_notifier_and_outcome_and_marks_a_failed_one() {
        Notifier failing =
                new Notifier() {
                    @Override
                    public String name() {
                        return "failing";
                    }

                    @Override
                    public void send(FeedbackNotification notification) {
                        throw new IllegalStateException("down");
                    }
                };

        service(new RecordingNotifier(), failing)
                .build()
                .submit(report("idea", "Dark mode", List.of()), SubmissionContext.ANONYMOUS);

        assertThat(
                        telemetry.count(
                                "earful.notifications",
                                Map.of(
                                        "earful.notifier",
                                        "recording",
                                        "earful.notification.outcome",
                                        "sent")))
                .isEqualTo(1);
        assertThat(
                        telemetry.count(
                                "earful.notifications",
                                Map.of(
                                        "earful.notifier",
                                        "failing",
                                        "earful.notification.outcome",
                                        "failed")))
                .isEqualTo(1);
        SpanData failed =
                telemetry.spans("earful.notify").stream()
                        .filter(s -> "failing".equals(attribute(s, "earful.notifier")))
                        .findFirst()
                        .orElseThrow();
        assertThat(failed.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(failed.getStatus().getDescription()).isEqualTo("down");
    }

    @Test
    void a_failing_file_store_marks_its_span_and_the_report_is_still_accepted() {
        FileStore broken =
                (id, files) -> {
                    throw new IllegalStateException("bucket gone");
                };

        accepted(
                service()
                        .files(broken)
                        .build()
                        .submit(
                                report("bug", "m", List.of(Samples.of(FileKind.PNG))),
                                SubmissionContext.ANONYMOUS));

        SpanData files = telemetry.span("earful.files.save");
        assertThat(files.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(files.getStatus().getDescription()).isEqualTo("bucket gone");
        SpanData root = telemetry.span("earful.report.submit");
        assertThat(attribute(root, "earful.report.outcome")).isEqualTo("accepted");
        assertThat(root.getStatus().getStatusCode()).isEqualTo(StatusCode.UNSET);
    }

    @Test
    void a_report_that_could_not_be_stored_is_an_error() {
        FeedbackStore broken =
                report -> {
                    throw new IllegalStateException("database down");
                };
        FeedbackService service =
                FeedbackService.builder(broken)
                        .dispatcher(NotificationDispatcher.INLINE)
                        .openTelemetry(telemetry.sdk)
                        .build();

        assertThatThrownBy(
                        () ->
                                service.submit(
                                        report("bug", "m", List.of()), SubmissionContext.ANONYMOUS))
                .hasMessage("database down");

        SpanData save = telemetry.span("earful.store.save");
        assertThat(save.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(save.getStatus().getDescription()).isEqualTo("database down");
        SpanData root = telemetry.span("earful.report.submit");
        assertThat(root.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
        assertThat(root.getStatus().getDescription()).isEqualTo("the report could not be stored");
        assertThat(telemetry.points("earful.reports")).isEmpty();
    }

    @Test
    void a_queued_notification_keeps_the_report_span_as_its_parent() throws Exception {
        try (NotificationQueue queue = new NotificationQueue()) {
            service()
                    .dispatcher(queue)
                    .build()
                    .submit(report("bug", "m", List.of()), SubmissionContext.ANONYMOUS);
            assertThat(queue.awaitIdle(Duration.ofSeconds(10))).isTrue();
        }

        SpanData root = telemetry.span("earful.report.submit");
        SpanData notify = telemetry.span("earful.notify");
        assertThat(notify.getTraceId()).isEqualTo(root.getTraceId());
        assertThat(notify.getParentSpanId()).isEqualTo(root.getSpanId());
    }

    @Test
    void a_report_event_carries_the_trace_it_was_stored_in() {
        RecordingPublisher tasks = new RecordingPublisher("tasks");
        FeedbackStore eventing =
                EventingStore.wrap(
                        store, List.of(tasks), EventOptions.builder("https://x").build());
        UUID id =
                accepted(
                        FeedbackService.builder(eventing)
                                .dispatcher(NotificationDispatcher.INLINE)
                                .openTelemetry(telemetry.sdk)
                                .build()
                                .submit(
                                        report("bug", "m", List.of()),
                                        SubmissionContext.ANONYMOUS));

        // Written while earful.store.save is current, as in TypeScript and .NET.
        SpanData save = telemetry.span("earful.store.save");
        assertThat(save.getTraceId())
                .isEqualTo(telemetry.span("earful.report.submit").getTraceId());
        MemoryDelivery delivery =
                store.delivery(ReportEvents.eventId(id, ReportEventTypes.CREATED, 1), "tasks");
        assertThat(delivery).isNotNull();
        String payload = delivery.payload();
        assertThat(payload)
                .contains(
                        "\"traceparent\":\"00-"
                                + save.getTraceId()
                                + "-"
                                + save.getSpanId()
                                + "-"
                                + save.getSpanContext().getTraceFlags().asHex()
                                + "\"");
    }

    @Test
    void without_an_open_telemetry_it_uses_the_global_one_and_submits_as_before() {
        UUID id =
                accepted(
                        FeedbackService.builder(store)
                                .dispatcher(NotificationDispatcher.INLINE)
                                .build()
                                .submit(
                                        report("bug", "m", List.of()),
                                        SubmissionContext.ANONYMOUS));

        assertThat(store.reports).containsKey(id);
        assertThat(telemetry.spans()).isEmpty();
    }
}
