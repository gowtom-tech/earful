package dev.earful.spring;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.FeedbackStore;
import dev.earful.testing.MemoryFeedbackStore;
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

/** A real Spring Boot app with only a store bean: the endpoint answers at earful.path. */
@SpringBootTest(
        classes = EarfulEndToEndTest.App.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = "earful.path=/api/feedback")
class EarfulEndToEndTest {
    @SpringBootApplication
    static class App {
        @Bean
        MemoryFeedbackStore store() {
            return new MemoryFeedbackStore();
        }
    }

    @LocalServerPort int port;

    @Autowired FeedbackStore store;

    @Test
    void stores_a_report_posted_as_json() throws Exception {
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
                                                        "{\"message\":\"The Pay button does nothing\",\"category\":\"bug\"}"))
                                        .build(),
                                HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).isEqualTo(202);
        assertThat(response.headers().firstValue("X-Content-Type-Options")).contains("nosniff");
        assertThat(((MemoryFeedbackStore) store).reports.values())
                .singleElement()
                .satisfies(r -> assertThat(r.message()).isEqualTo("The Pay button does nothing"));
    }
}
