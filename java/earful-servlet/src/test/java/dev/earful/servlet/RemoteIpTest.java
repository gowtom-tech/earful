package dev.earful.servlet;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.FeedbackService;
import dev.earful.testing.MemoryFeedbackStore;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.function.UnaryOperator;
import org.apache.catalina.Context;
import org.apache.catalina.startup.Tomcat;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** docs/privacy.md: the visitor's IP leaves the server only when the host asks for it. */
class RemoteIpTest {
    @TempDir Path baseDir;

    private final Tomcat tomcat = new Tomcat();
    private final List<@Nullable String> seen = Collections.synchronizedList(new ArrayList<>());

    @AfterEach
    void stop() throws Exception {
        tomcat.stop();
        tomcat.destroy();
    }

    private int send(UnaryOperator<FeedbackServlet.Builder> configure) throws Exception {
        FeedbackService service =
                FeedbackService.builder(new MemoryFeedbackStore())
                        .challenge(
                                (token, remoteIp) -> {
                                    seen.add(remoteIp);
                                    return true;
                                })
                        .build();
        tomcat.setBaseDir(baseDir.toString());
        tomcat.setPort(0);
        Context context = tomcat.addContext("", null);
        Tomcat.addServlet(
                        context,
                        "feedback",
                        configure.apply(FeedbackServlet.builder(service).rateLimiter(null)).build())
                .addMapping("/feedback");
        tomcat.getConnector();
        tomcat.start();
        try (HttpClient http = HttpClient.newHttpClient()) {
            return http.send(
                            HttpRequest.newBuilder(
                                            URI.create(
                                                    "http://127.0.0.1:"
                                                            + tomcat.getConnector().getLocalPort()
                                                            + "/feedback"))
                                    .header("Content-Type", "application/json")
                                    .POST(
                                            HttpRequest.BodyPublishers.ofString(
                                                    "{\"message\":\"hi\",\"challengeToken\":\"t\"}"))
                                    .build(),
                            HttpResponse.BodyHandlers.ofString())
                    .statusCode();
        }
    }

    @Test
    void sends_no_ip_to_the_verifier_by_default() throws Exception {
        assertThat(send(b -> b)).isEqualTo(202);
        assertThat(seen).containsExactly((String) null);
    }

    @Test
    void sends_the_ip_the_host_chooses() throws Exception {
        assertThat(send(b -> b.remoteIp(request -> "203.0.113.7"))).isEqualTo(202);
        assertThat(seen).containsExactly("203.0.113.7");
    }
}
