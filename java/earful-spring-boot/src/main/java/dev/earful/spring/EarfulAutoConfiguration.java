package dev.earful.spring;

import dev.earful.ChallengeVerifier;
import dev.earful.FeedbackService;
import dev.earful.FeedbackStore;
import dev.earful.FileSanitizer;
import dev.earful.FileScanner;
import dev.earful.FileStore;
import dev.earful.NotificationDispatcher;
import dev.earful.Notifier;
import dev.earful.RateLimiter;
import dev.earful.TokenBucketRateLimiter;
import dev.earful.TriageStore;
import dev.earful.servlet.FeedbackServlet;
import dev.earful.servlet.TriageServlet;
import dev.earful.slack.SlackNotifier;
import java.time.Clock;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.web.servlet.ServletRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/**
 * Mounts the feedback endpoint in a servlet web application that defines a {@link FeedbackStore}
 * bean. Optional beans are picked up when present: a {@link FileStore}, {@link Notifier}s, a {@link
 * NotificationDispatcher}, {@link FileSanitizer}s, a {@link FileScanner}, a {@link
 * ChallengeVerifier} and a {@link RateLimiter}. Define your own {@link FeedbackService} bean to
 * take full control of it. The triage API is mounted when {@code earful.triage.tokens} is set and
 * the store is a {@link TriageStore}. With earful-slack on the classpath, {@code
 * earful.slack.webhook-url} adds a {@link SlackNotifier}.
 */
@AutoConfiguration
@ConditionalOnWebApplication(type = ConditionalOnWebApplication.Type.SERVLET)
@ConditionalOnBean(FeedbackStore.class)
@EnableConfigurationProperties(EarfulProperties.class)
public class EarfulAutoConfiguration {
    /** The service, from the store and whatever adapters the application defines. */
    @Bean
    @ConditionalOnMissingBean
    public FeedbackService earfulFeedbackService(
            FeedbackStore store,
            ObjectProvider<FileStore> files,
            ObjectProvider<Notifier> notifiers,
            ObjectProvider<NotificationDispatcher> dispatcher,
            ObjectProvider<FileSanitizer> sanitizers,
            ObjectProvider<FileScanner> scanner,
            ObjectProvider<ChallengeVerifier> challenge,
            EarfulProperties properties) {
        FeedbackService.Builder builder =
                FeedbackService.builder(store)
                        .appName(properties.getAppName())
                        .notifiers(notifiers.orderedStream().toList())
                        .sanitizers(sanitizers.orderedStream().toList());
        files.ifAvailable(builder::files);
        dispatcher.ifAvailable(builder::dispatcher);
        scanner.ifAvailable(builder::scanner);
        challenge.ifAvailable(builder::challenge);
        return builder.build();
    }

    /** The feedback endpoint at {@code earful.path}. */
    @Bean
    public ServletRegistrationBean<FeedbackServlet> earfulFeedbackServlet(
            FeedbackService service,
            ObjectProvider<RateLimiter> rateLimiter,
            EarfulProperties properties) {
        EarfulProperties.RateLimit limit = properties.getRateLimit();
        RateLimiter limiter =
                limit.isEnabled()
                        ? rateLimiter.getIfAvailable(
                                () ->
                                        new TokenBucketRateLimiter(
                                                limit.getCapacity(),
                                                limit.getPerMinute() / 60,
                                                10_000,
                                                Clock.systemUTC()))
                        : null;
        FeedbackServlet servlet =
                FeedbackServlet.builder(service)
                        .rateLimiter(limiter)
                        .storeUserAgent(properties.isStoreUserAgent())
                        .build();
        ServletRegistrationBean<FeedbackServlet> bean =
                new ServletRegistrationBean<>(servlet, properties.getPath());
        bean.setName("earfulFeedback");
        return bean;
    }

    /**
     * The triage API at {@code earful.triage.path}, when tokens are set and the store can triage.
     */
    @Bean
    @ConditionalOnBean(TriageStore.class)
    @org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
            "earful.triage.tokens[0]")
    public ServletRegistrationBean<TriageServlet> earfulTriageServlet(
            TriageStore store, ObjectProvider<FileStore> files, EarfulProperties properties) {
        TriageServlet.Builder builder = TriageServlet.builder(store).files(files.getIfAvailable());
        properties.getTriage().getTokens().forEach(builder::token);
        String path = properties.getTriage().getPath();
        ServletRegistrationBean<TriageServlet> bean =
                new ServletRegistrationBean<>(
                        builder.build(), path.endsWith("/*") ? path : path + "/*");
        bean.setName("earfulTriage");
        return bean;
    }

    /** Slack, only when earful-slack is on the classpath (it is an optional dependency). */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(SlackNotifier.class)
    static class SlackConfiguration {
        /** Posts each report to the channel at {@code earful.slack.webhook-url}. */
        @Bean
        @ConditionalOnMissingBean
        @org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
                "earful.slack.webhook-url")
        SlackNotifier earfulSlackNotifier(EarfulProperties properties) {
            return SlackNotifier.builder(properties.getSlack().getWebhookUrl()).build();
        }
    }
}
