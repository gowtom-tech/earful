package dev.earful.webhook;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpServer;
import dev.earful.EventOptions;
import dev.earful.EventPublisher;
import dev.earful.EventRelay;
import dev.earful.EventingStore;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.FeedbackStore;
import dev.earful.OutboxEvent;
import dev.earful.ReportEventTypes;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MutableClock;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpTimeoutException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** Posting to a real local HTTP server; ported from .NET's WebhookPublisherTests. */
class WebhookPublisherTest {
    private static final String SECRET = StandardWebhooksTest.SECRET;

    /** What the server received. */
    record Received(String method, String path, Headers headers, String body) {}

    private final List<Received> received = new CopyOnWriteArrayList<>();
    private final AtomicInteger status = new AtomicInteger(200);
    private final CountDownLatch hang = new CountDownLatch(1);
    private volatile boolean hanging;
    private final HttpServer server = start();

    private HttpServer start() {
        try {
            HttpServer s =
                    HttpServer.create(
                            new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
            s.createContext(
                    "/",
                    exchange -> {
                        byte[] body = exchange.getRequestBody().readAllBytes();
                        received.add(
                                new Received(
                                        exchange.getRequestMethod(),
                                        exchange.getRequestURI().getPath(),
                                        exchange.getRequestHeaders(),
                                        new String(body, StandardCharsets.UTF_8)));
                        if (hanging) {
                            try {
                                // Never answers: only the publisher's own timeout ends the request.
                                hang.await();
                            } catch (InterruptedException e) {
                                Thread.currentThread().interrupt();
                            }
                        }
                        int code = status.get();
                        if (code >= 300 && code < 400) {
                            exchange.getResponseHeaders().add("Location", "/elsewhere");
                        }
                        exchange.sendResponseHeaders(code, -1);
                        exchange.close();
                    });
            s.setExecutor(java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor());
            s.start();
            return s;
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    @AfterEach
    void stop() {
        hang.countDown();
        server.stop(0);
    }

    private URI hook() {
        return URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/earful");
    }

    private WebhookPublisher.Builder publisher() {
        return WebhookPublisher.builder(hook(), SECRET).name("agent");
    }

    private static OutboxEvent event(String json) {
        return new OutboxEvent(
                "r:dev.earful.report.created.v1:1",
                ReportEventTypes.CREATED,
                UUID.randomUUID(),
                json);
    }

    private static OutboxEvent event() {
        return event("{\"id\":\"r:dev.earful.report.created.v1:1\"}");
    }

    @Test
    void posts_the_event_bytes_signed_per_standard_webhooks() throws Exception {
        Instant now = Instant.ofEpochSecond(1_800_000_000);
        OutboxEvent e = event("{\"message\":\"café ☕ 😀\"}");
        publisher().clock(Clock.fixed(now, ZoneOffset.UTC)).build().publish(e);

        assertThat(received).hasSize(1);
        Received r = received.get(0);
        assertThat(r.method()).isEqualTo("POST");
        assertThat(r.path()).isEqualTo("/earful");
        assertThat(r.body()).isEqualTo(e.json());
        assertThat(r.headers().getFirst("Content-Type"))
                .isEqualTo("application/cloudevents+json; charset=utf-8");
        assertThat(r.headers().getFirst("webhook-id")).isEqualTo(e.id());
        assertThat(r.headers().getFirst("webhook-timestamp")).isEqualTo("1800000000");
        assertThat(r.headers().getFirst("webhook-signature"))
                .isEqualTo(StandardWebhooks.sign(SECRET, e.id(), 1_800_000_000, e.json()));
        assertThatCode(() -> StandardWebhooks.verify(SECRET, r.headers()::getFirst, r.body(), now))
                .doesNotThrowAnyException();
    }

    @Test
    void counts_any_2xx_as_delivered_and_throws_otherwise() throws Exception {
        WebhookPublisher p = publisher().build();
        status.set(204);
        p.publish(event());
        status.set(202);
        p.publish(event());
        status.set(500);
        assertThatThrownBy(() -> p.publish(event()))
                .isInstanceOf(IOException.class)
                .hasMessageContaining("500");
        // A redirect is not a delivery, and is never followed.
        status.set(302);
        int before = received.size();
        assertThatThrownBy(() -> p.publish(event())).isInstanceOf(IOException.class);
        assertThat(received).hasSize(before + 1);
    }

    @Test
    void gives_up_after_the_timeout() {
        hanging = true;
        WebhookPublisher p = publisher().timeout(Duration.ofMillis(200)).build();
        assertThatThrownBy(() -> p.publish(event())).isInstanceOf(HttpTimeoutException.class);
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "https://user:hunter2-secret@example.com/hook",
                "https://user@example.com/hook",
                "https://:hunter2-secret@example.com/"
            })
    void refuses_credentials_in_the_url_without_repeating_them(String url) {
        assertThatThrownBy(() -> WebhookPublisher.builder(URI.create(url), SECRET).build())
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("credentials")
                .hasMessageNotContaining("hunter2")
                .hasMessageNotContaining("user");
    }

    @Test
    void refuses_a_relative_or_non_http_url_a_bad_secret_and_a_bad_timeout() {
        for (String url : List.of("/hook", "ftp://x/", "mailto:a@example.com")) {
            assertThatThrownBy(() -> WebhookPublisher.builder(URI.create(url), SECRET).build())
                    .as(url)
                    .isInstanceOf(IllegalArgumentException.class);
        }
        assertThatThrownBy(
                        () ->
                                WebhookPublisher.builder(URI.create("https://x/"), "whsec_c2hvcnQ=")
                                        .build())
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> publisher().timeout(Duration.ZERO).build())
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void takes_its_name_and_email_opt_in_from_the_builder() {
        EventPublisher p =
                WebhookPublisher.builder(URI.create("https://x/"), SECRET)
                        .name("support-desk")
                        .includeContactEmail(true)
                        .build();
        assertThat(p.name()).isEqualTo("support-desk");
        assertThat(p.includeContactEmail()).isTrue();
        EventPublisher defaults =
                WebhookPublisher.builder(URI.create("https://x/"), SECRET).build();
        assertThat(defaults.name()).isEqualTo("webhook");
        assertThat(defaults.includeContactEmail()).isFalse();
    }

    @Test
    void is_retried_by_the_relay_after_a_500_and_delivered_on_the_200() throws Exception {
        MutableClock clock = new MutableClock(Instant.now());
        WebhookPublisher publisher = publisher().clock(clock).build();
        MemoryFeedbackStore raw = new MemoryFeedbackStore();
        EventOptions options =
                EventOptions.builder("https://shop.example")
                        .backoffBase(Duration.ofSeconds(10))
                        .build();
        FeedbackStore store =
                EventingStore.wrap(raw, List.of(publisher), options, clock, () -> null);
        store.save(
                new FeedbackReport(
                        UUID.randomUUID(),
                        "bug",
                        "m",
                        null,
                        null,
                        null,
                        null,
                        List.of(),
                        FeedbackStatus.NEW,
                        clock.instant(),
                        null,
                        null));
        try (EventRelay relay =
                EventRelay.builder(store, List.of(publisher), options)
                        .clock(clock)
                        .random(() -> 0.999999)
                        .build()) {
            status.set(500);
            assertThat(relay.relayOnce().get("agent").failed()).isEqualTo(1);
            status.set(200);
            clock.advance(Duration.ofSeconds(10));
            assertThat(relay.relayOnce().get("agent").delivered()).isEqualTo(1);
            clock.advance(Duration.ofHours(1));
            assertThat(relay.relayOnce().get("agent").claimed()).isZero();
        }
        assertThat(received).hasSize(2);
        assertThat(received.get(1).headers().getFirst("webhook-id"))
                .isEqualTo(received.get(0).headers().getFirst("webhook-id"));
        assertThat(received.get(1).body())
                .isEqualTo(received.get(0).body())
                .isEqualTo(raw.deliveries().get(0).payload());
    }
}
