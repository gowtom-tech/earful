package dev.earful.spring;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.ReportEventTypes;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.RecordingPublisher;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.context.annotation.Bean;

/**
 * A real Spring Boot app with events on: a report sent to the endpoint and a decision recorded
 * through the triage API both land in the store's outbox, each for the publisher.
 */
@SpringBootTest(
        classes = EarfulEventsEndToEndTest.App.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "earful.events.source=https://shop.example",
            "earful.events.relay.enabled=false",
            "earful.triage.tokens[0]=test-token"
        })
class EarfulEventsEndToEndTest {
    @SpringBootApplication
    static class App {
        @Bean
        MemoryFeedbackStore store() {
            return new MemoryFeedbackStore();
        }

        @Bean
        RecordingPublisher tasks() {
            return new RecordingPublisher("tasks");
        }
    }

    @LocalServerPort int port;

    @Autowired MemoryFeedbackStore store;

    private HttpResponse<String> post(String path, String body, String... headers)
            throws Exception {
        try (HttpClient http = HttpClient.newHttpClient()) {
            return http.send(
                    HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                            .header("Content-Type", "application/json")
                            .headers(headers.length == 0 ? new String[] {"X-None", "-"} : headers)
                            .POST(HttpRequest.BodyPublishers.ofString(body))
                            .build(),
                    HttpResponse.BodyHandlers.ofString());
        }
    }

    @Test
    void the_endpoint_and_the_triage_api_write_events_to_the_outbox() throws Exception {
        assertThat(
                        post("/api/feedback", "{\"message\":\"The pay button does nothing\"}")
                                .statusCode())
                .isEqualTo(202);
        String shortRef = store.reports.keySet().iterator().next().toString().substring(0, 8);
        assertThat(
                        post(
                                        "/api/feedback/triage/reports/" + shortRef + "/status",
                                        "{\"status\":\"addressed\",\"actor\":\"agent:test\"}",
                                        "Authorization",
                                        "Bearer test-token")
                                .statusCode())
                .isEqualTo(204);
        assertThat(store.deliveries())
                .extracting(d -> d.entry().type())
                .containsExactlyInAnyOrder(
                        ReportEventTypes.CREATED, ReportEventTypes.STATUS_CHANGED);
        assertThat(store.deliveries())
                .allSatisfy(d -> assertThat(d.entry().publisher()).isEqualTo("tasks"));
        assertThat(store.deliveries())
                .filteredOn(d -> d.entry().type().equals(ReportEventTypes.STATUS_CHANGED))
                .singleElement()
                .satisfies(
                        d -> assertThat(d.entry().payload()).contains("\"actor\":\"agent:test\""));
    }
}
