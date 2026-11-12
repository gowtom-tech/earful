package dev.earful.spring;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.EventPublisher;
import dev.earful.EventRelay;
import dev.earful.FeedbackService;
import dev.earful.NotificationDispatcher;
import dev.earful.RawSubmission;
import dev.earful.SubmissionContext;
import dev.earful.SubmitResult;
import dev.earful.servlet.TriageServlet;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.RecordingPublisher;
import dev.earful.testing.TelemetryCapture;
import dev.earful.testing.Waiting;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.WebApplicationContextRunner;
import org.springframework.boot.web.servlet.ServletRegistrationBean;
import org.springframework.context.ApplicationContext;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

/** The application's OpenTelemetry bean gets Earful's spans and metrics (docs/telemetry.md). */
class EarfulTelemetryAutoConfigurationTest {
    private static final String TOKEN = "triage-token";

    private final TelemetryCapture telemetry = new TelemetryCapture();
    private final MemoryFeedbackStore raw = new MemoryFeedbackStore();
    private final WebApplicationContextRunner runner =
            new WebApplicationContextRunner()
                    .withConfiguration(AutoConfigurations.of(EarfulAutoConfiguration.class))
                    .withBean(MemoryFeedbackStore.class, () -> raw)
                    .withBean(NotificationDispatcher.class, () -> NotificationDispatcher.INLINE)
                    .withBean(EventPublisher.class, () -> new RecordingPublisher("desk"))
                    .withPropertyValues(
                            "earful.events.source=https://shop.example",
                            "earful.triage.tokens[0]=" + TOKEN);

    @AfterEach
    void close() {
        telemetry.close();
    }

    private static UUID submit(ApplicationContext context) {
        SubmitResult result =
                context.getBean(FeedbackService.class)
                        .submit(
                                new RawSubmission(
                                        "bug", "It broke", null, null, List.of(), null, null),
                                SubmissionContext.ANONYMOUS);
        return ((SubmitResult.Accepted) result).id();
    }

    private static int decide(ApplicationContext context, UUID id) throws Exception {
        @SuppressWarnings("unchecked") // because: the bean is registered as this generic type
        ServletRegistrationBean<TriageServlet> triage =
                (ServletRegistrationBean<TriageServlet>) context.getBean("earfulTriageServlet");
        MockHttpServletRequest request =
                new MockHttpServletRequest(
                        "POST", "/api/feedback/triage/reports/" + id + "/status");
        request.setPathInfo("/reports/" + id + "/status");
        request.addHeader("Authorization", "Bearer " + TOKEN);
        request.setContentType("application/json");
        request.setContent(
                "{\"status\":\"addressed\",\"actor\":\"agent:devbox\"}"
                        .getBytes(StandardCharsets.UTF_8));
        MockHttpServletResponse response = new MockHttpServletResponse();
        triage.getServlet().service(request, response);
        return response.getStatus();
    }

    @Test
    void the_applications_open_telemetry_gets_the_reports_events_relay_and_triage_signals() {
        runner.withBean(OpenTelemetry.class, () -> telemetry.sdk)
                .run(
                        context -> {
                            UUID id = submit(context);
                            SpanData save = telemetry.span("earful.store.save");
                            assertThat(raw.deliveries())
                                    .singleElement()
                                    .satisfies(
                                            d ->
                                                    assertThat(d.payload())
                                                            .contains(
                                                                    "\"traceparent\":\"00-"
                                                                            + save.getTraceId()
                                                                            + "-"
                                                                            + save.getSpanId()));
                            assertThat(
                                            telemetry.count(
                                                    "earful.reports",
                                                    Map.of(
                                                            "earful.report.category",
                                                            "bug",
                                                            "earful.report.outcome",
                                                            "accepted")))
                                    .isEqualTo(1);

                            context.getBean(EventRelay.class).relayOnce();
                            Waiting.until(
                                    () -> !telemetry.spans("earful.event.deliver").isEmpty(),
                                    Duration.ofSeconds(10));
                            assertThat(telemetry.span("earful.event.deliver").getTraceId())
                                    .isEqualTo(save.getTraceId());

                            assertThat(decide(context, id)).isEqualTo(204);
                            assertThat(
                                            telemetry.count(
                                                    "earful.decisions",
                                                    Map.of(
                                                            "earful.report.status",
                                                            "addressed",
                                                            "earful.actor.kind",
                                                            "agent")))
                                    .isEqualTo(1);
                        });
    }

    @Test
    void without_an_open_telemetry_bean_everything_works_as_before() {
        runner.run(
                context -> {
                    assertThat(context).hasNotFailed();
                    UUID id = submit(context);
                    assertThat(decide(context, id)).isEqualTo(204);
                    assertThat(telemetry.spans()).isEmpty();
                    assertThat(raw.deliveries())
                            .hasSize(2)
                            .allSatisfy(d -> assertThat(d.payload()).doesNotContain("traceparent"));
                });
    }
}
