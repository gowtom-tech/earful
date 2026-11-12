package dev.earful.spring;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.EventPublisher;
import dev.earful.EventRelay;
import dev.earful.FeedbackService;
import dev.earful.FeedbackStore;
import dev.earful.NotificationDispatcher;
import dev.earful.RawSubmission;
import dev.earful.SubmissionContext;
import dev.earful.SubmitResult;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.RecordingPublisher;
import dev.earful.webhook.WebhookPublisher;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.FilteredClassLoader;
import org.springframework.boot.test.context.runner.WebApplicationContextRunner;
import org.springframework.context.ApplicationContext;

/** Report events from properties: a webhook publisher, the event-writing store and the relay. */
class EarfulEventsAutoConfigurationTest {
    private static final String SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";

    private final MemoryFeedbackStore raw = new MemoryFeedbackStore();
    private final WebApplicationContextRunner runner =
            new WebApplicationContextRunner()
                    .withConfiguration(AutoConfigurations.of(EarfulAutoConfiguration.class))
                    .withBean(FeedbackStore.class, () -> raw)
                    .withBean(NotificationDispatcher.class, () -> NotificationDispatcher.INLINE);

    private static UUID submit(ApplicationContext context) {
        SubmitResult result =
                context.getBean(FeedbackService.class)
                        .submit(
                                new RawSubmission(
                                        "bug", "It broke", null, null, List.of(), null, null),
                                SubmissionContext.ANONYMOUS);
        return ((SubmitResult.Accepted) result).id();
    }

    @Test
    void writes_no_events_and_runs_no_relay_without_a_publisher() {
        runner.withPropertyValues("earful.events.source=https://shop.example")
                .run(
                        context -> {
                            assertThat(context).hasNotFailed().doesNotHaveBean(EventRelay.class);
                            submit(context);
                            assertThat(raw.deliveries()).isEmpty();
                        });
    }

    @Test
    void adds_a_webhook_publisher_and_the_relay_and_writes_each_report_event() {
        runner.withPropertyValues(
                        "earful.events.source=https://shop.example",
                        "earful.events.webhook.url=https://hooks.example/earful",
                        "earful.events.webhook.secret=" + SECRET,
                        "earful.events.webhook.name=tasks",
                        "earful.events.webhook.include-contact-email=true")
                .run(
                        context -> {
                            assertThat(context).hasSingleBean(EventRelay.class);
                            WebhookPublisher webhook = context.getBean(WebhookPublisher.class);
                            assertThat(webhook.name()).isEqualTo("tasks");
                            assertThat(webhook.includeContactEmail()).isTrue();
                            assertThat(context.getBean(EventRelay.class).publishers())
                                    .containsExactly(webhook);
                            UUID id = submit(context);
                            assertThat(raw.deliveries())
                                    .singleElement()
                                    .satisfies(
                                            d -> {
                                                assertThat(d.entry().publisher())
                                                        .isEqualTo("tasks");
                                                assertThat(d.entry().reportId()).isEqualTo(id);
                                                assertThat(d.payload())
                                                        .contains(
                                                                "\"source\":\"https://shop.example\"");
                                            });
                        });
    }

    @Test
    void relays_to_publishers_the_application_defines_unless_the_relay_is_turned_off() {
        WebApplicationContextRunner withPublisher =
                runner.withBean(EventPublisher.class, () -> new RecordingPublisher("desk"))
                        .withPropertyValues("earful.events.source=https://shop.example");
        withPublisher.run(
                context -> {
                    assertThat(context).hasSingleBean(EventRelay.class);
                    submit(context);
                    assertThat(raw.deliveries()).hasSize(1);
                });
        withPublisher
                .withPropertyValues("earful.events.relay.enabled=false")
                .run(
                        context -> {
                            assertThat(context).hasNotFailed().doesNotHaveBean(EventRelay.class);
                            submit(context);
                            assertThat(raw.deliveries()).hasSize(2);
                        });
    }

    @Test
    void fails_to_start_without_a_source_or_an_outbox_rather_than_lose_events() {
        runner.withBean(EventPublisher.class, () -> new RecordingPublisher("desk"))
                .run(context -> assertThat(context).hasFailed());
        new WebApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(EarfulAutoConfiguration.class))
                .withBean(FeedbackStore.class, () -> report -> {})
                .withBean(EventPublisher.class, () -> new RecordingPublisher("desk"))
                .withPropertyValues("earful.events.source=https://shop.example")
                .run(
                        context ->
                                assertThat(context)
                                        .getFailure()
                                        .rootCause()
                                        .hasMessageContaining("no outbox"));
        runner.withPropertyValues(
                        "earful.events.source=https://shop.example",
                        "earful.events.webhook.url=https://hooks.example/earful")
                .run(
                        context ->
                                assertThat(context)
                                        .getFailure()
                                        .rootCause()
                                        .hasMessageContaining("earful.events.webhook.secret"));
    }

    @Test
    void leaves_the_webhook_out_when_earful_webhook_is_not_on_the_classpath() {
        runner.withClassLoader(new FilteredClassLoader(WebhookPublisher.class))
                .withPropertyValues(
                        "earful.events.source=https://shop.example",
                        "earful.events.webhook.url=https://hooks.example/earful",
                        "earful.events.webhook.secret=" + SECRET)
                .run(
                        context ->
                                assertThat(context)
                                        .hasNotFailed()
                                        .doesNotHaveBean(EventRelay.class)
                                        .doesNotHaveBean("earfulWebhookPublisher"));
    }
}
