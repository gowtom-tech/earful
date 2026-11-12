package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * The Java events must be the golden files byte for byte, the same files the TypeScript and .NET
 * tests read (contract/events/golden, built from input.json). Ported from EventContractTests.cs.
 */
class EventContractTest {
    private static final JsonNode INPUT = Contract.json("events/golden/input.json");
    private static final String SOURCE = INPUT.get("source").asText();

    private static @Nullable String text(JsonNode node, String field) {
        JsonNode value = node.get(field);
        return value == null || value.isNull() ? null : value.asText();
    }

    static FeedbackReport report() {
        JsonNode r = INPUT.get("report");
        List<StoredFile> files = new ArrayList<>();
        r.get("files")
                .forEach(
                        f ->
                                files.add(
                                        new StoredFile(
                                                f.get("key").asText(),
                                                f.get("contentType").asText(),
                                                f.get("size").asLong())));
        return new FeedbackReport(
                UUID.fromString(r.get("id").asText()),
                r.get("category").asText(),
                r.get("message").asText(),
                text(r, "contactEmail"),
                text(r, "page"),
                text(r, "reporterId"),
                text(r, "userAgent"),
                files,
                r.get("status").asText(),
                Instant.parse(r.get("createdAt").asText()),
                null,
                null);
    }

    private static StatusChange change(@Nullable StatusChangeDetails details) {
        JsonNode c = INPUT.get("statusChange");
        return new StatusChange(
                report().id(),
                c.get("previousStatus").asText(),
                c.get("status").asText(),
                text(c, "resolution"),
                Instant.parse(c.get("changedAt").asText()),
                c.get("sequence").asInt(),
                details);
    }

    private static EventTraceContext trace() {
        JsonNode t = INPUT.get("traceContext");
        return new EventTraceContext(t.get("traceparent").asText(), t.get("tracestate").asText());
    }

    private static void assertGolden(String name, String json) {
        assertThat(json.getBytes(StandardCharsets.UTF_8))
                .as(name)
                .isEqualTo(Contract.bytes("events/golden/" + name));
    }

    @Test
    void created_matches_the_golden_file_byte_for_byte() {
        assertGolden("report.created.json", ReportEvents.created(report(), SOURCE, false, null));
    }

    @Test
    void created_with_the_reply_email_matches_the_golden_file_byte_for_byte() {
        assertGolden(
                "report.created.contact-email.json",
                ReportEvents.created(report(), SOURCE, true, null));
    }

    @Test
    void status_changed_matches_the_golden_file_byte_for_byte() {
        assertGolden(
                "report.status_changed.json",
                ReportEvents.statusChanged(change(null), SOURCE, null));
    }

    @Test
    void status_changed_with_actor_reason_and_links_matches_the_golden_file_byte_for_byte() {
        JsonNode d = INPUT.get("statusChangeDetails");
        List<StatusChangeDetails.Link> links = new ArrayList<>();
        d.get("links")
                .forEach(
                        l ->
                                links.add(
                                        new StatusChangeDetails.Link(
                                                l.get("rel").asText(), l.get("href").asText())));
        StatusChangeDetails details =
                new StatusChangeDetails(d.get("actor").asText(), d.get("reason").asText(), links);
        assertGolden(
                "report.status_changed.details.json",
                ReportEvents.statusChanged(change(details), SOURCE, null));
    }

    @Test
    void created_with_trace_context_matches_the_golden_file_byte_for_byte() {
        assertGolden(
                "report.created.traced.json",
                ReportEvents.created(report(), SOURCE, false, trace()));
    }

    @Test
    void status_changed_with_trace_context_matches_the_golden_file_byte_for_byte() {
        assertGolden(
                "report.status_changed.traced.json",
                ReportEvents.statusChanged(change(null), SOURCE, trace()));
    }

    @Test
    void details_with_no_links_leave_links_out() {
        String json =
                ReportEvents.statusChanged(
                        change(new StatusChangeDetails("agent:x", null, List.of())), SOURCE, null);
        assertThat(json)
                .contains("\"actor\":\"agent:x\"")
                .doesNotContain("\"links\"", "\"reason\"");
    }

    private static JsonNode parse(String json) throws Exception {
        return new ObjectMapper().readTree(json);
    }

    /** A malformed value is dropped, never sent; tracestate means nothing without traceparent. */
    @ParameterizedTest
    @ValueSource(
            strings = {
                "",
                "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
                "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
                "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
                "00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01",
                "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra",
                " 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\n",
            })
    void a_malformed_traceparent_is_left_out_with_its_tracestate(String traceparent)
            throws Exception {
        JsonNode e =
                parse(
                        ReportEvents.created(
                                report(),
                                SOURCE,
                                false,
                                new EventTraceContext(traceparent, "congo=t61rcWkgMzE")));
        assertThat(e.has("traceparent")).isFalse();
        assertThat(e.has("tracestate")).isFalse();
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {"a=b\nc=d", "a=é"})
    void a_bad_or_empty_tracestate_is_left_out_and_the_traceparent_kept(@Nullable String tracestate)
            throws Exception {
        String good = trace().traceParent();
        for (String s : java.util.Arrays.asList(tracestate, "x".repeat(513))) {
            JsonNode e =
                    parse(
                            ReportEvents.created(
                                    report(), SOURCE, false, new EventTraceContext(good, s)));
            assertThat(e.get("traceparent").asText()).isEqualTo(good);
            assertThat(e.has("tracestate")).isFalse();
        }
    }

    @Test
    void the_id_is_report_type_sequence() {
        assertThat(
                        ReportEvents.eventId(
                                UUID.fromString("3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e"),
                                ReportEventTypes.STATUS_CHANGED,
                                7))
                .isEqualTo(
                        "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e:dev.earful.report.status_changed.v1:7");
    }

    @Test
    void needs_a_source_and_a_known_type() {
        assertThatThrownBy(() -> ReportEvents.created(report(), "", false, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> ReportEventTypes.schemaOf("dev.earful.unknown.v1"))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void escapes_a_lone_surrogate_as_json_stringify_does() throws Exception {
        FeedbackReport r = report();
        FeedbackReport lone =
                new FeedbackReport(
                        r.id(),
                        r.category(),
                        "a\ud83db",
                        r.contactEmail(),
                        r.page(),
                        r.reporterId(),
                        r.userAgent(),
                        r.files(),
                        r.status(),
                        r.createdAt(),
                        null,
                        null);
        assertThat(ReportEvents.created(lone, SOURCE, false, null)).contains("\"a\\ud83db\"");
    }
}
