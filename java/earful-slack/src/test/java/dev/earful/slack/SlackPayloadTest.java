package dev.earful.slack;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.earful.FeedbackNotification;
import dev.earful.NotificationFile;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

/** The message body, as .NET's SlackTests and packages/slack/test/slack.test.ts check it. */
class SlackPayloadTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    static FeedbackNotification notification(String message, String page, int files) {
        return new FeedbackNotification(
                UUID.fromString("3f2b8c1d-0000-4000-8000-000000000001"),
                "Acme feedback: bug",
                "bug",
                message,
                page,
                false,
                null,
                Instant.EPOCH,
                IntStream.rangeClosed(1, files)
                        .mapToObj(
                                i ->
                                        new NotificationFile(
                                                i + ".png", "image/png", new byte[] {1}, true))
                        .toList(),
                files > 0 ? files + " picture" : null);
    }

    static FeedbackNotification notification() {
        return notification("<!channel> & <https://evil.example|click>", "/x", 1);
    }

    private static JsonNode build(FeedbackNotification n) throws Exception {
        return JSON.readTree(SlackPayload.build(n));
    }

    private static List<String> fieldTexts(JsonNode body) {
        List<String> texts = new ArrayList<>();
        body.at("/blocks/2/fields").forEach(f -> texts.add(f.get("text").asText()));
        return texts;
    }

    @Test
    void escapes_visitor_text_so_it_cannot_mention_or_link() throws Exception {
        JsonNode body = build(notification());
        assertThat(body.at("/blocks/1/text/text").asText())
                .isEqualTo("&lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;");
        assertThat(body.at("/blocks/1/text/type").asText()).isEqualTo("mrkdwn");
        assertThat(body.toString()).doesNotContain("<!channel>");
    }

    @Test
    void escapes_the_page_field_too() throws Exception {
        JsonNode body = build(notification("hi", "/x?<!here>", 0));
        assertThat(fieldTexts(body)).contains("*Page*\n/x?&lt;!here&gt;");
    }

    @Test
    void escape_replaces_only_ampersand_and_angle_brackets() {
        assertThat(SlackPayload.escape("a&b<c>d \"e\" *f* _g_"))
                .isEqualTo("a&amp;b&lt;c&gt;d \"e\" *f* _g_");
        assertThat(SlackPayload.escape("&amp;")).isEqualTo("&amp;amp;");
        assertThat(SlackPayload.escape("")).isEmpty();
    }

    @Test
    void builds_a_header_a_message_and_the_shared_fields() throws Exception {
        JsonNode body = build(notification("hello", "/x", 0));
        assertThat(body.get("text").asText()).isEqualTo("Acme feedback: bug");
        assertThat(body.get("blocks")).hasSize(3);
        assertThat(body.at("/blocks/0/type").asText()).isEqualTo("header");
        assertThat(body.at("/blocks/0/text/type").asText()).isEqualTo("plain_text");
        assertThat(body.at("/blocks/0/text/text").asText()).isEqualTo("Acme feedback: bug");
        assertThat(body.at("/blocks/1/type").asText()).isEqualTo("section");
        assertThat(body.at("/blocks/1/text/text").asText()).isEqualTo("hello");
        assertThat(body.at("/blocks/2/type").asText()).isEqualTo("section");
        assertThat(fieldTexts(body))
                .containsExactly(
                        "*Page*\n/x", "*Reply possible*\nno email given", "*Ref*\n3f2b8c1d");
        body.at("/blocks/2/fields")
                .forEach(f -> assertThat(f.get("type").asText()).isEqualTo("mrkdwn"));
    }

    @Test
    void says_files_are_not_shown() throws Exception {
        assertThat(fieldTexts(build(notification())))
                .contains("*Attachments*\n1 not shown here (Slack webhooks cannot carry files)");
        assertThat(fieldTexts(build(notification("hi", "/x", 3))))
                .contains("*Attachments*\n3 not shown here (Slack webhooks cannot carry files)");
    }

    @Test
    void caps_what_slack_would_refuse() throws Exception {
        FeedbackNotification n = notification("m".repeat(5000), "p".repeat(3000), 0);
        FeedbackNotification longTitle =
                new FeedbackNotification(
                        n.reportId(),
                        "t".repeat(200),
                        n.category(),
                        n.message(),
                        n.page(),
                        n.replyPossible(),
                        n.reporterLabel(),
                        n.createdAt(),
                        n.files(),
                        n.filesNote());
        JsonNode body = build(longTitle);
        String header = body.at("/blocks/0/text/text").asText();
        String message = body.at("/blocks/1/text/text").asText();
        String page = fieldTexts(body).get(0);
        assertThat(header).hasSize(150).endsWith("…").startsWith("ttt");
        assertThat(message).hasSize(3000).endsWith("…").startsWith("mmm");
        assertThat(page).hasSize(2000).endsWith("…").startsWith("*Page*\nppp");
        assertThat(body.get("text").asText()).isEqualTo("t".repeat(200));
    }

    @Test
    void writes_valid_json_for_any_text() throws Exception {
        String hostile = "quote \" backslash \\ newline \n tab \t nul \u0000 bell \u0007 é 🐛  ";
        JsonNode body = build(notification(hostile, "/x", 0));
        assertThat(body.at("/blocks/1/text/text").asText()).isEqualTo(hostile);
    }
}
