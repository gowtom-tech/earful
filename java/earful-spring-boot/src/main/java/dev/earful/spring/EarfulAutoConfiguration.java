package dev.earful.spring;

import dev.earful.ChallengeVerifier;
import dev.earful.EarfulTelemetry;
import dev.earful.EventOptions;
import dev.earful.EventPublisher;
import dev.earful.EventRelay;
import dev.earful.EventingStore;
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
import dev.earful.webhook.WebhookPublisher;
import io.opentelemetry.api.OpenTelemetry;
import java.net.URI;
import java.time.Clock;
import java.util.List;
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
 *
 * <p>Report events (docs/events.md): with any {@link EventPublisher} bean, the service and the
 * triage API write events through the store's outbox ({@link EventingStore}), and an {@link
 * EventRelay} runs with the application unless {@code earful.events.relay.enabled=false}. {@code
 * earful.events.source} is then required, and the store must have an outbox: startup fails rather
 * than lose events. With earful-webhook on the classpath, {@code earful.events.webhook.url} and
 * {@code .secret} add a {@link WebhookPublisher}.
 *
 * <p>Telemetry (docs/telemetry.md): the service, the triage API and the relay send their spans and
 * metrics to the application's {@link OpenTelemetry} bean when there is one, else to {@code
 * GlobalOpenTelemetry}; each event carries the trace of the span current when it is written.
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
            ObjectProvider<EventPublisher> publishers,
            ObjectProvider<OpenTelemetry> openTelemetry,
            EarfulProperties properties) {
        FeedbackService.Builder builder =
                FeedbackService.builder(withEvents(store, publishers, properties))
                        .appName(properties.getAppName())
                        .notifiers(notifiers.orderedStream().toList())
                        .sanitizers(sanitizers.orderedStream().toList());
        files.ifAvailable(builder::files);
        dispatcher.ifAvailable(builder::dispatcher);
        scanner.ifAvailable(builder::scanner);
        challenge.ifAvailable(builder::challenge);
        openTelemetry.ifAvailable(builder::openTelemetry);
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
                                                10_000))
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
            TriageStore store,
            ObjectProvider<FileStore> files,
            ObjectProvider<EventPublisher> publishers,
            ObjectProvider<OpenTelemetry> openTelemetry,
            EarfulProperties properties) {
        // With publishers it is an OutboxStore, so a triage store still.
        TriageStore triage = (TriageStore) withEvents(store, publishers, properties);
        TriageServlet.Builder builder = TriageServlet.builder(triage).files(files.getIfAvailable());
        properties.getTriage().getTokens().forEach(builder::token);
        openTelemetry.ifAvailable(builder::openTelemetry);
        String path = properties.getTriage().getPath();
        ServletRegistrationBean<TriageServlet> bean =
                new ServletRegistrationBean<>(
                        builder.build(), path.endsWith("/*") ? path : path + "/*");
        bean.setName("earfulTriage");
        return bean;
    }

    /**
     * The store that writes events when there are publishers ({@link EventingStore#wrap}), else
     * {@code store}. It keeps no state, so the service and the triage API may each have one.
     */
    private static FeedbackStore withEvents(
            FeedbackStore store,
            ObjectProvider<EventPublisher> publishers,
            EarfulProperties properties) {
        List<EventPublisher> all = publishers.orderedStream().toList();
        // Each event carries the trace it was written in (EarfulTelemetry::currentTraceContext).
        return all.isEmpty()
                ? store
                : EventingStore.wrap(
                        store,
                        all,
                        eventOptions(properties),
                        Clock.systemUTC(),
                        EarfulTelemetry::currentTraceContext);
    }

    private static EventOptions eventOptions(EarfulProperties properties) {
        String source = properties.getEvents().getSource();
        if (source == null || source.isEmpty()) {
            throw new IllegalStateException(
                    "Earful event publishers are configured: set earful.events.source, e.g. to the site's https URL.");
        }
        return EventOptions.builder(source).build();
    }

    /**
     * Relays events to the publishers while the application runs; closed with it, handing back what
     * it leased but had not sent.
     */
    @Bean(initMethod = "start", destroyMethod = "close")
    @ConditionalOnBean(EventPublisher.class)
    @org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
            value = "earful.events.relay.enabled",
            matchIfMissing = true)
    public EventRelay earfulEventRelay(
            FeedbackStore store,
            ObjectProvider<EventPublisher> publishers,
            ObjectProvider<OpenTelemetry> openTelemetry,
            EarfulProperties properties) {
        EventRelay.Builder builder =
                EventRelay.builder(
                        store, publishers.orderedStream().toList(), eventOptions(properties));
        openTelemetry.ifAvailable(builder::openTelemetry);
        return builder.build();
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

    /** A webhook publisher, only when earful-webhook is on the classpath (optional too). */
    @Configuration(proxyBeanMethods = false)
    @ConditionalOnClass(WebhookPublisher.class)
    static class WebhookConfiguration {
        /** POSTs each event to {@code earful.events.webhook.url}, signed with its secret. */
        @Bean
        @org.springframework.boot.autoconfigure.condition.ConditionalOnProperty(
                "earful.events.webhook.url")
        WebhookPublisher earfulWebhookPublisher(EarfulProperties properties) {
            EarfulProperties.Webhook webhook = properties.getEvents().getWebhook();
            String url = java.util.Objects.requireNonNull(webhook.getUrl());
            String secret = webhook.getSecret();
            if (secret == null || secret.isEmpty()) {
                throw new IllegalStateException(
                        "earful.events.webhook.url is set: set earful.events.webhook.secret too.");
            }
            return WebhookPublisher.builder(URI.create(url), secret)
                    .name(webhook.getName())
                    .includeContactEmail(webhook.isIncludeContactEmail())
                    .build();
        }
    }
}
