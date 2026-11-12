package dev.earful.servlet;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.FeedbackService;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import org.apache.catalina.Context;
import org.apache.catalina.startup.Tomcat;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** What the contract suite cannot reach: a report store that fails. */
class FeedbackServletTest {
    @TempDir Path baseDir;

    private final Tomcat tomcat = new Tomcat();
    private final HttpClient http = HttpClient.newHttpClient();

    @AfterEach
    void stop() throws Exception {
        tomcat.stop();
        tomcat.destroy();
        http.close();
    }

    @Test
    void a_failing_store_answers_500_with_a_problem() throws Exception {
        FeedbackService failing =
                FeedbackService.builder(
                                report -> {
                                    throw new IllegalStateException("database down");
                                })
                        .build();
        tomcat.setBaseDir(baseDir.toString());
        tomcat.setPort(0);
        Context context = tomcat.addContext("", null);
        Tomcat.addServlet(
                        context,
                        "feedback",
                        FeedbackServlet.builder(failing).rateLimiter(null).build())
                .addMapping("/feedback");
        tomcat.getConnector();
        tomcat.start();
        HttpResponse<String> response =
                http.send(
                        HttpRequest.newBuilder(
                                        URI.create(
                                                "http://127.0.0.1:"
                                                        + tomcat.getConnector().getLocalPort()
                                                        + "/feedback"))
                                .header("Content-Type", "application/json")
                                .POST(HttpRequest.BodyPublishers.ofString("{\"message\":\"hi\"}"))
                                .build(),
                        HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).isEqualTo(500);
        assertThat(response.headers().firstValue("Content-Type").orElse(""))
                .startsWith("application/problem+json");
        assertThat(response.body())
                .contains("\"status\":500", "The report could not be stored. Please try again.")
                .doesNotContain("database down");
    }
}
