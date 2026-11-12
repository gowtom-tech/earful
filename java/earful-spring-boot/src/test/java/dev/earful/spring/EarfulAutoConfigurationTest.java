package dev.earful.spring;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.FeedbackService;
import dev.earful.FeedbackStore;
import dev.earful.slack.SlackNotifier;
import dev.earful.testing.MemoryFeedbackStore;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.FilteredClassLoader;
import org.springframework.boot.test.context.runner.WebApplicationContextRunner;
import org.springframework.boot.web.servlet.ServletRegistrationBean;

/** What the auto-configuration mounts, and when it stays out of the way. */
class EarfulAutoConfigurationTest {
    private final WebApplicationContextRunner runner =
            new WebApplicationContextRunner()
                    .withConfiguration(AutoConfigurations.of(EarfulAutoConfiguration.class));

    @Test
    void does_nothing_without_a_feedback_store() {
        runner.run(
                context ->
                        assertThat(context)
                                .doesNotHaveBean(FeedbackService.class)
                                .doesNotHaveBean("earfulFeedbackServlet"));
    }

    @Test
    void mounts_the_endpoint_at_the_configured_path() {
        runner.withBean(FeedbackStore.class, MemoryFeedbackStore::new)
                .withPropertyValues("earful.path=/feedback", "earful.app-name=Acme")
                .run(
                        context -> {
                            assertThat(context).hasSingleBean(FeedbackService.class);
                            ServletRegistrationBean<?> bean =
                                    context.getBean(
                                            "earfulFeedbackServlet", ServletRegistrationBean.class);
                            assertThat(bean.getUrlMappings()).containsExactly("/feedback");
                        });
    }

    @Test
    void mounts_triage_only_with_a_token_and_a_store_that_can_triage() {
        runner.withBean(FeedbackStore.class, MemoryFeedbackStore::new)
                .run(context -> assertThat(context).doesNotHaveBean("earfulTriageServlet"));
        runner.withBean(MemoryFeedbackStore.class, MemoryFeedbackStore::new)
                .withPropertyValues("earful.triage.tokens[0]=secret")
                .run(
                        context -> {
                            ServletRegistrationBean<?> bean =
                                    context.getBean(
                                            "earfulTriageServlet", ServletRegistrationBean.class);
                            assertThat(bean.getUrlMappings())
                                    .containsExactly("/api/feedback/triage/*");
                        });
    }

    @Test
    void adds_slack_only_with_a_webhook_url() {
        runner.withBean(FeedbackStore.class, MemoryFeedbackStore::new)
                .run(context -> assertThat(context).doesNotHaveBean(SlackNotifier.class));
        runner.withBean(FeedbackStore.class, MemoryFeedbackStore::new)
                .withPropertyValues("earful.slack.webhook-url=https://hooks.slack.test/x")
                .run(context -> assertThat(context).hasSingleBean(SlackNotifier.class));
    }

    @Test
    void leaves_slack_out_when_earful_slack_is_not_on_the_classpath() {
        runner.withBean(FeedbackStore.class, MemoryFeedbackStore::new)
                .withClassLoader(new FilteredClassLoader(SlackNotifier.class))
                .withPropertyValues("earful.slack.webhook-url=https://hooks.slack.test/x")
                .run(
                        context ->
                                assertThat(context)
                                        .hasNotFailed()
                                        .hasSingleBean(FeedbackService.class)
                                        .doesNotHaveBean("earfulSlackNotifier"));
    }

    @Test
    void keeps_a_service_the_application_defines() {
        runner.withBean(FeedbackStore.class, MemoryFeedbackStore::new)
                .withBean(
                        "mine",
                        FeedbackService.class,
                        () -> FeedbackService.builder(new MemoryFeedbackStore()).build())
                .run(
                        context ->
                                assertThat(context)
                                        .hasSingleBean(FeedbackService.class)
                                        .hasBean("mine"));
    }
}
