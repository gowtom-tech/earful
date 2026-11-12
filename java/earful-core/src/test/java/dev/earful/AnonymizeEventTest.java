package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;

/**
 * Account deletion rewrites events still in the outbox (docs/events.md#privacy): the reporter id,
 * reply email and file keys go, every other byte stays as the golden files have it.
 */
class AnonymizeEventTest {
    private static final String FILES =
            "[{\"key\":\"3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e/1.png\",\"contentType\":\"image/png\",\"size\":1234},"
                    + "{\"key\":\"3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e/2.webm\",\"contentType\":\"video/webm\",\"size\":98765}]";

    private static String golden(String name) {
        return new String(Contract.bytes("events/golden/" + name), StandardCharsets.UTF_8);
    }

    private static String scrubbed(String golden) {
        return golden.replace("\"reporterId\":\"user-42\"", "\"reporterId\":null")
                .replace("\"files\":" + FILES, "\"files\":[]")
                .replace("\"contactEmail\":\"person@example.com\"", "\"contactEmail\":null");
    }

    @Test
    void removes_the_reporter_id_reply_email_and_files_and_keeps_every_other_byte() {
        String golden = golden("report.created.contact-email.json");
        assertThat(golden).contains(FILES, "user-42", "person@example.com");
        assertThat(ReportEvents.anonymize(golden)).isEqualTo(scrubbed(golden));
    }

    @Test
    void adds_no_reply_email_to_an_event_that_had_none() {
        String golden = golden("report.created.json");
        String anonymized = ReportEvents.anonymize(golden);
        assertThat(anonymized).isEqualTo(scrubbed(golden)).doesNotContain("contactEmail");
    }

    @Test
    void keeps_the_trace_context() {
        String golden = golden("report.created.traced.json");
        assertThat(ReportEvents.anonymize(golden))
                .isEqualTo(scrubbed(golden))
                .contains("\"traceparent\":\"00-4bf92f3577b34da6a3ce929d0e0e4736-");
    }

    @Test
    void leaves_status_changes_and_types_it_does_not_know_unchanged() {
        String status = golden("report.status_changed.details.json");
        assertThat(ReportEvents.anonymize(status)).isEqualTo(status);
        String other = "{ \"type\": \"dev.earful.report.decision_recorded.v1\", \"data\": {} }";
        assertThat(ReportEvents.anonymize(other)).isEqualTo(other);
    }

    @Test
    void reads_any_json_whitespace_escapes_and_numbers() {
        String json =
                "{ \"specversion\" : \"1.0\", \"type\":\"dev.earful.report.created.v1\",\n"
                        + " \"data\": {\"reporterId\": \"u\", \"message\": \"\\u00e9\\ud83d\\ude00\\/\\\"\","
                        + " \"n\": -1.5e3, \"ok\": false, \"none\": null, \"files\": [ {\"size\": 0} ] } }";
        assertThat(ReportEvents.anonymize(json))
                .isEqualTo(
                        "{\"specversion\":\"1.0\",\"type\":\"dev.earful.report.created.v1\","
                                + "\"data\":{\"reporterId\":null,\"message\":\"é😀/\\\"\","
                                + "\"n\":-1.5e3,\"ok\":false,\"none\":null,\"files\":[]}}");
    }

    @Test
    void refuses_what_is_not_json() {
        for (String bad : new String[] {"", "{", "{\"type\":}", "[1,]", "{\"a\":1} x", "\"\\x\""}) {
            assertThatThrownBy(() -> ReportEvents.anonymize(bad))
                    .as(bad)
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }
}
