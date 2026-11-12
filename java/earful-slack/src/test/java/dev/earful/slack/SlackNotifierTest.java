package dev.earful.slack;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/** Posting to a real local HTTP server, as .NET's SlackTests do with a fake handler. */
class SlackNotifierTest {
    /** The URL is the credential: anyone holding it can post to the channel. */
    private static final String PATH = "/services/T000/B000/SECRET-TOKEN-abc";

    private record Request(String method, String path, String contentType, String body) {}

    private final List<Request> requests = new CopyOnWriteArrayList<>();
    private final AtomicInteger status = new AtomicInteger(200);
    private volatile long delayMillis;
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
                        requests.add(
                                new Request(
                                        exchange.getRequestMethod(),
                                        exchange.getRequestURI().getPath(),
                                        String.valueOf(
                                                exchange.getRequestHeaders()
                                                        .getFirst("Content-Type")),
                                        new String(body, StandardCharsets.UTF_8)));
                        try {
                            Thread.sleep(delayMillis);
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                        }
                        byte[] answer = "ok".getBytes(StandardCharsets.UTF_8);
                        exchange.sendResponseHeaders(status.get(), answer.length);
                        exchange.getResponseBody().write(answer);
                        exchange.close();
                    });
            s.start();
            return s;
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private String hook() {
        return "http://127.0.0.1:" + server.getAddress().getPort() + PATH;
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    @Test
    void posts_json_to_the_webhook() throws Exception {
        SlackNotifier.builder(hook()).build().send(SlackPayloadTest.notification());
        assertThat(requests).hasSize(1);
        Request r = requests.get(0);
        assertThat(r.method()).isEqualTo("POST");
        assertThat(r.path()).isEqualTo(PATH);
        assertThat(r.contentType()).startsWith("application/json");
        assertThat(new ObjectMapper().readTree(r.body()).get("text").asText())
                .isEqualTo("Acme feedback: bug");
        assertThat(r.body()).isEqualTo(SlackPayload.build(SlackPayloadTest.notification()));
    }

    @Test
    void sends_the_body_as_utf8() throws Exception {
        SlackNotifier.builder(hook()).build().send(SlackPayloadTest.notification("é 🐛", "/x", 0));
        assertThat(
                        new ObjectMapper()
                                .readTree(requests.get(0).body())
                                .at("/blocks/1/text/text")
                                .asText())
                .isEqualTo("é 🐛");
    }

    @Test
    void skips_when_the_url_is_unset() throws Exception {
        for (String unset : new String[] {null, "", "   "}) {
            SlackNotifier.builder(unset).build().send(SlackPayloadTest.notification());
        }
        assertThat(requests).isEmpty();
    }

    @Test
    void trims_the_url() throws Exception {
        SlackNotifier.builder("  " + hook() + "\n").build().send(SlackPayloadTest.notification());
        assertThat(requests).hasSize(1);
    }

    @Test
    void throws_on_a_refusal_without_the_url() {
        status.set(500);
        assertThatThrownBy(
                        () ->
                                SlackNotifier.builder(hook())
                                        .build()
                                        .send(SlackPayloadTest.notification()))
                .isInstanceOf(IOException.class)
                .hasMessageContaining("500")
                .hasNoCause()
                .satisfies(e -> assertThat(e.getMessage()).doesNotContain("SECRET", "/services/"));
        assertThat(requests).hasSize(1);
    }

    @Test
    void throws_when_slack_cannot_be_reached_without_the_url() throws Exception {
        int closed;
        try (ServerSocket s = new ServerSocket(0)) {
            closed = s.getLocalPort();
        }
        String unreachable = "http://127.0.0.1:" + closed + PATH;
        assertThatThrownBy(
                        () ->
                                SlackNotifier.builder(unreachable)
                                        .build()
                                        .send(SlackPayloadTest.notification()))
                .isInstanceOf(IOException.class)
                .hasNoCause()
                .satisfies(e -> assertThat(e.getMessage()).doesNotContain("SECRET", "/services/"));
    }

    @Test
    void refuses_a_malformed_url_when_built_without_showing_it() {
        for (String malformed :
                new String[] {
                    "https://hooks.slack.test/services/SECRET TOKEN",
                    "https://hooks_slack.test/services/SECRET-TOKEN",
                    "https:/services/SECRET-TOKEN",
                    "ftp://hooks.slack.test/services/SECRET-TOKEN",
                    "hooks.slack.test/services/SECRET-TOKEN"
                }) {
            assertThatThrownBy(() -> SlackNotifier.builder(malformed).build())
                    .as(malformed)
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasNoCause()
                    .satisfies(
                            e -> assertThat(e.getMessage()).doesNotContain("SECRET", "/services/"));
        }
    }

    @Test
    void gives_up_after_the_timeout() {
        delayMillis = 2000;
        long started = System.nanoTime();
        assertThatThrownBy(
                        () ->
                                SlackNotifier.builder(hook())
                                        .timeout(Duration.ofMillis(200))
                                        .build()
                                        .send(SlackPayloadTest.notification()))
                .isInstanceOf(IOException.class)
                .hasNoCause()
                .satisfies(e -> assertThat(e.getMessage()).doesNotContain("SECRET", "/services/"));
        assertThat(Duration.ofNanos(System.nanoTime() - started))
                .isLessThan(Duration.ofMillis(1500));
    }

    @Test
    void uses_the_given_http_client() throws Exception {
        try (java.net.http.HttpClient client = java.net.http.HttpClient.newHttpClient()) {
            SlackNotifier.builder(hook())
                    .httpClient(client)
                    .build()
                    .send(SlackPayloadTest.notification());
        }
        assertThat(requests).hasSize(1);
    }

    @Test
    void is_named_slack() {
        assertThat(SlackNotifier.builder(null).build().name()).isEqualTo("slack");
    }

    @Test
    void refuses_a_timeout_that_is_not_positive() {
        assertThatThrownBy(() -> SlackNotifier.builder(hook()).timeout(Duration.ZERO))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
