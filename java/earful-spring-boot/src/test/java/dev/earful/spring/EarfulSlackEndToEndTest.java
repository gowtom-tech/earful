package dev.earful.spring;

import static org.assertj.core.api.Assertions.assertThat;

import com.sun.net.httpserver.HttpServer;
import dev.earful.testing.MemoryFeedbackStore;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/**
 * A Spring Boot app with a store and {@code earful.slack.webhook-url}, and nothing else: a report
 * posted to the endpoint arrives at the webhook as a Slack message.
 */
@SpringBootTest(
        classes = EarfulSlackEndToEndTest.App.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class EarfulSlackEndToEndTest {
    private static final BlockingQueue<String> POSTED = new LinkedBlockingQueue<>();
    private static final HttpServer SLACK = startSlack();

    private static HttpServer startSlack() {
        try {
            HttpServer server =
                    HttpServer.create(
                            new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
            server.createContext(
                    "/services/T000/B000/XYZ",
                    exchange -> {
                        POSTED.add(
                                new String(
                                        exchange.getRequestBody().readAllBytes(),
                                        StandardCharsets.UTF_8));
                        exchange.sendResponseHeaders(200, -1);
                        exchange.close();
                    });
            server.start();
            return server;
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    @DynamicPropertySource
    static void slackUrl(DynamicPropertyRegistry registry) {
        registry.add(
                "earful.slack.webhook-url",
                () ->
                        "http://127.0.0.1:"
                                + SLACK.getAddress().getPort()
                                + "/services/T000/B000/XYZ");
        registry.add("earful.app-name", () -> "Acme");
    }

    @AfterAll
    static void stopSlack() {
        SLACK.stop(0);
    }

    @SpringBootApplication
    static class App {
        @Bean
        MemoryFeedbackStore store() {
            return new MemoryFeedbackStore();
        }
    }

    @LocalServerPort int port;

    @Test
    void posts_each_report_to_the_channel() throws Exception {
        HttpResponse<String> response =
                HttpClient.newHttpClient()
                        .send(
                                HttpRequest.newBuilder(
                                                URI.create(
                                                        "http://127.0.0.1:"
                                                                + port
                                                                + "/api/feedback"))
                                        .header("Content-Type", "application/json")
                                        .POST(
                                                HttpRequest.BodyPublishers.ofString(
                                                        "{\"category\":\"bug\",\"message\":\"The <!channel> button is broken\"}"))
                                        .build(),
                                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).isEqualTo(202);
        String posted = POSTED.poll(10, TimeUnit.SECONDS);
        assertThat(posted).as("a Slack message within 10 s").isNotNull();
        assertThat(posted)
                .contains("\"text\":\"Acme feedback: bug\"")
                .contains("The &lt;!channel&gt; button is broken")
                .doesNotContain("<!channel>");
    }
}
