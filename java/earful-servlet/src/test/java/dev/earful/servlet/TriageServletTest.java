package dev.earful.servlet;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.AnonymizeResult;
import dev.earful.FeedbackReport;
import dev.earful.StatusChangeDetails;
import dev.earful.StoredFile;
import dev.earful.TriageStore;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.TelemetryCapture;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.apache.catalina.Context;
import org.apache.catalina.startup.Tomcat;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * What the contract suite cannot see: the servlet in a real container, mounted under another
 * prefix, and the edges of its request parsing. The suite (java/run-contract.sh) covers the rest.
 */
class TriageServletTest {
    private static final String TOKEN = "test-token";
    private static final UUID ID = UUID.fromString("3f2b8c1d-0000-4000-8000-000000000001");

    @TempDir Path baseDir;

    private final RecordingStore store = new RecordingStore();
    private final TelemetryCapture telemetry = new TelemetryCapture();
    private final HttpClient http = HttpClient.newHttpClient();
    private Tomcat tomcat = new Tomcat();
    private String base = "";

    /** Remembers the details of each decision, which the memory store does not keep. */
    private static final class RecordingStore implements TriageStore {
        final MemoryFeedbackStore inner = new MemoryFeedbackStore();
        @Nullable StatusChangeDetails lastDetails;

        @Override
        public void save(FeedbackReport report) {
            inner.save(report);
        }

        @Override
        public List<FeedbackReport> list(@Nullable String status, int limit) {
            return inner.list(status, limit);
        }

        @Override
        public Optional<FeedbackReport> find(String idOrPrefix) {
            return inner.find(idOrPrefix);
        }

        @Override
        public boolean setStatus(
                UUID id,
                String status,
                @Nullable String resolution,
                @Nullable StatusChangeDetails details) {
            lastDetails = details;
            return inner.setStatus(id, status, resolution, details);
        }

        @Override
        public AnonymizeResult anonymizeReporter(String reporterId) {
            return inner.anonymizeReporter(reporterId);
        }
    }

    @BeforeEach
    void start() throws Exception {
        store.save(
                new FeedbackReport(
                        ID,
                        "bug",
                        "It broke",
                        "visitor@example.com",
                        "/x",
                        "user-1",
                        null,
                        List.of(new StoredFile(ID + "/1.png", "image/png", 64)),
                        "new",
                        Instant.parse("2026-11-07T10:00:00Z"),
                        null,
                        null));
        tomcat.setBaseDir(baseDir.toString());
        tomcat.setPort(0);
        Context context = tomcat.addContext("", null);
        Tomcat.addServlet(
                        context,
                        "triage",
                        TriageServlet.builder(store)
                                .token(TOKEN)
                                .openTelemetry(telemetry.sdk)
                                .build())
                .addMapping("/api/feedback/triage/*");
        tomcat.getConnector();
        tomcat.start();
        base = "http://127.0.0.1:" + tomcat.getConnector().getLocalPort() + "/api/feedback/triage";
    }

    @AfterEach
    void stop() throws Exception {
        tomcat.stop();
        tomcat.destroy();
        http.close();
        telemetry.close();
    }

    private HttpResponse<String> send(HttpRequest.Builder request) throws Exception {
        return http.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(URI.create(base + path))
                .header("Authorization", "Bearer " + TOKEN);
    }

    private HttpResponse<String> decide(String body) throws Exception {
        return send(
                request("/reports/3f2b8c1d/status")
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(body)));
    }

    @Test
    void routes_relative_to_wherever_it_is_mounted() throws Exception {
        HttpResponse<String> list = send(request("/reports"));
        assertThat(list.statusCode()).isEqualTo(200);
        assertThat(list.body()).startsWith("[{\"id\":\"" + ID + "\",\"shortRef\":\"3f2b8c1d\"");
        assertThat(list.body()).doesNotContain("visitor@example.com", "user-1", ID + "/1.png");
        assertThat(send(request("/reports/3f2b8c1d")).statusCode()).isEqualTo(200);
        assertThat(send(request("")).statusCode()).isEqualTo(404);
        assertThat(send(request("/other")).statusCode()).isEqualTo(404);
        assertThat(send(request("/reports/")).statusCode()).isEqualTo(404);
        assertThat(send(request("/reports//files/1")).statusCode()).isEqualTo(404);
    }

    @Test
    void answers_404_to_a_route_under_the_wrong_method() throws Exception {
        assertThat(send(request("/reports").DELETE()).statusCode()).isEqualTo(404);
        assertThat(send(request("/reports/3f2b8c1d/status")).statusCode()).isEqualTo(404);
        assertThat(store.inner.reports.get(ID).status()).isEqualTo("new");
    }

    @Test
    void takes_the_scheme_in_any_case_and_refuses_other_tokens() throws Exception {
        HttpRequest.Builder lower =
                HttpRequest.newBuilder(URI.create(base + "/reports"))
                        .header("Authorization", "bearer " + TOKEN);
        assertThat(send(lower).statusCode()).isEqualTo(200);
        HttpResponse<String> wrong =
                send(
                        HttpRequest.newBuilder(URI.create(base + "/reports"))
                                .header("Authorization", "Bearer other"));
        assertThat(wrong.statusCode()).isEqualTo(401);
        assertThat(wrong.headers().firstValue("WWW-Authenticate")).contains("Bearer");
    }

    @Test
    void records_a_decision_with_its_links_whatever_the_text_contains() throws Exception {
        HttpResponse<String> response =
                decide(
                        "{\"status\":\"addressed\",\"resolution\":\"Fixed \\\"links\\\": [x]\","
                                + "\"actor\":\"agent:devbox\",\"reason\":\"a } in text ]\","
                                + "\"links\":[{\"rel\":\"pull-request\",\"href\":\"https://example.com/pr/1\"}]}");
        assertThat(response.statusCode()).isEqualTo(204);
        assertThat(store.inner.reports.get(ID).resolution()).isEqualTo("Fixed \"links\": [x]");
        assertThat(store.lastDetails)
                .isEqualTo(
                        new StatusChangeDetails(
                                "agent:devbox",
                                "a } in text ]",
                                List.of(
                                        new StatusChangeDetails.Link(
                                                "pull-request", "https://example.com/pr/1"))));
    }

    private long decisions(String status, String actorKind) {
        return telemetry.count(
                "earful.decisions",
                Map.of("earful.report.status", status, "earful.actor.kind", actorKind));
    }

    @Test
    void counts_each_decision_by_status_and_kind_of_actor_from_a_fixed_set() throws Exception {
        assertThat(decide("{\"status\":\"addressed\",\"actor\":\"agent:devbox\"}").statusCode())
                .isEqualTo(204);
        assertThat(decide("{\"status\":\"in_progress\",\"actor\":\"person:alex\"}").statusCode())
                .isEqualTo(204);
        assertThat(decide("{\"status\":\"declined\",\"actor\":\"Alex\"}").statusCode())
                .isEqualTo(204);
        assertThat(decide("{\"status\":\"declined\",\"actor\":\"Agent:devbox\"}").statusCode())
                .isEqualTo(204);
        assertThat(
                        decide("{\"status\":\"declined\",\"actor\":\"" + "a".repeat(21) + ":x\"}")
                                .statusCode())
                .isEqualTo(204);
        assertThat(decide("{\"status\":\"new\"}").statusCode()).isEqualTo(204);

        assertThat(decisions("addressed", "agent")).isEqualTo(1);
        assertThat(decisions("in_progress", "person")).isEqualTo(1);
        assertThat(decisions("declined", "other")).isEqualTo(3);
        assertThat(decisions("new", "unknown")).isEqualTo(1);
    }

    @Test
    void does_not_count_a_refused_decision_or_one_for_a_missing_report() throws Exception {
        assertThat(decide("{\"status\":\"bogus\",\"actor\":\"agent:x\"}").statusCode())
                .isEqualTo(400);
        HttpResponse<String> missing =
                send(
                        request("/reports/00000000/status")
                                .header("Content-Type", "application/json")
                                .POST(
                                        HttpRequest.BodyPublishers.ofString(
                                                "{\"status\":\"addressed\"}")));
        assertThat(missing.statusCode()).isEqualTo(404);

        assertThat(telemetry.points("earful.decisions")).isEmpty();
    }

    @Test
    void reports_each_bad_link_by_position() throws Exception {
        HttpResponse<String> response =
                decide(
                        "{\"status\":\"addressed\",\"links\":["
                                + "{\"rel\":\"ok\",\"href\":\"https://example.com\"},"
                                + "{\"rel\":\"js\",\"href\":\"javascript:alert(1)\"},"
                                + "{\"rel\":\"\",\"href\":\"https://example.com\"},"
                                + "\"https://example.com\","
                                + "{\"rel\":\"relative\",\"href\":\"/pr/1\"}]}");
        assertThat(response.statusCode()).isEqualTo(400);
        assertThat(response.body())
                .contains("\"links[1]\"", "\"links[2]\"", "\"links[3]\"", "\"links[4]\"")
                .doesNotContain("\"links[0]\"");
        assertThat(store.inner.reports.get(ID).status()).isEqualTo("new");
    }

    @Test
    void refuses_links_that_are_not_a_short_array() throws Exception {
        String eleven = "{\"rel\":\"r\",\"href\":\"https://example.com\"},".repeat(11);
        assertThat(
                        decide(
                                        "{\"status\":\"addressed\",\"links\":["
                                                + eleven.substring(0, eleven.length() - 1)
                                                + "]}")
                                .body())
                .contains("links must be an array of at most 10 items.");
        assertThat(decide("{\"status\":\"addressed\",\"links\":{}}").body())
                .contains("links must be an array of at most 10 items.");
        assertThat(decide("{\"status\":\"addressed\",\"links\":null}").statusCode()).isEqualTo(204);
    }

    @Test
    void refuses_fields_of_the_wrong_type() throws Exception {
        HttpResponse<String> response = decide("{\"status\":1,\"actor\":true,\"reason\":[]}");
        assertThat(response.statusCode()).isEqualTo(400);
        assertThat(response.body())
                .contains(
                        "\"status\":[\"status must be a string.\"]",
                        "\"actor\":[\"actor must be a string.\"]",
                        "\"reason\":[\"reason must be a string.\"]");
    }

    @Test
    void refuses_a_body_that_is_not_one_json_object() throws Exception {
        for (String body :
                List.of("", "[]", "\"addressed\"", "{\"status\":\"new\"} x", "[".repeat(5000))) {
            HttpResponse<String> response = decide(body);
            assertThat(response.statusCode()).as(body).isEqualTo(400);
            assertThat(response.body()).contains("The body must be a JSON object.");
        }
    }

    @Test
    void refuses_a_body_over_64_kib_with_or_without_a_length() throws Exception {
        String big = "{\"status\":\"addressed\",\"reason\":\"" + "x".repeat(70_000) + "\"}";
        assertThat(decide(big).statusCode()).isEqualTo(413);
        HttpResponse<String> chunked =
                send(
                        request("/reports/3f2b8c1d/status")
                                .header("Content-Type", "application/json")
                                .POST(
                                        HttpRequest.BodyPublishers.ofInputStream(
                                                () ->
                                                        new java.io.ByteArrayInputStream(
                                                                big.getBytes(
                                                                        java.nio.charset
                                                                                .StandardCharsets
                                                                                .UTF_8)))));
        assertThat(chunked.statusCode()).isEqualTo(413);
        assertThat(store.inner.reports.get(ID).status()).isEqualTo("new");
    }

    @Test
    void checks_the_body_before_looking_up_the_report() throws Exception {
        HttpResponse<String> response =
                send(
                        request("/reports/ffffffff/status")
                                .POST(
                                        HttpRequest.BodyPublishers.ofString(
                                                "{\"status\":\"nope\"}")));
        assertThat(response.statusCode()).isEqualTo(400);
        assertThat(response.body()).contains("Unknown status: nope.");
    }

    @Test
    void needs_a_token_to_build() {
        assertThatThrownBy(() -> TriageServlet.builder(store).build())
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> TriageServlet.builder(store).token(" "))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
