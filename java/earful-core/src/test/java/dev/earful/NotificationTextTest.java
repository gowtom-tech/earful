package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/** docs/contract.md, "Notifications". */
class NotificationTextTest {
    private static final UUID ID = UUID.fromString("3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e");

    private static FeedbackNotification notification(
            String page, String reporter, boolean reply, String filesNote) {
        return new FeedbackNotification(
                ID,
                "Acme feedback: bug",
                "bug",
                "The Pay button does nothing.",
                page,
                reply,
                reporter,
                Instant.parse("2026-11-07T10:00:00Z"),
                List.of(),
                filesNote);
    }

    @Test
    void lists_every_field_in_order() {
        assertThat(
                        NotificationText.fields(
                                notification(
                                        "/checkout",
                                        "Ada (ada@acme.example)",
                                        true,
                                        "2 pictures, 1 video")))
                .containsExactly(
                        new NotificationText.Field("Page", "/checkout"),
                        new NotificationText.Field("Reporter", "Ada (ada@acme.example)"),
                        new NotificationText.Field("Reply possible", "yes, email stored"),
                        new NotificationText.Field("Ref", "3f2b8c1d"),
                        new NotificationText.Field("Attachments", "2 pictures, 1 video"));
    }

    @Test
    void leaves_out_what_is_not_there() {
        assertThat(NotificationText.fields(notification(null, null, false, null)))
                .containsExactly(
                        new NotificationText.Field("Page", "-"),
                        new NotificationText.Field("Reply possible", "no email given"),
                        new NotificationText.Field("Ref", "3f2b8c1d"));
        assertThat(NotificationText.fields(notification(null, "", false, ""))).hasSize(3);
    }

    @Test
    void renders_title_message_and_fields_as_plain_text() {
        assertThat(NotificationText.render(notification("/checkout", null, false, "1 picture")))
                .isEqualTo(
                        "Acme feedback: bug\n\nThe Pay button does nothing.\n\nPage: /checkout\nReply possible: no email given\nRef: 3f2b8c1d\nAttachments: 1 picture");
    }

    @Test
    void describes_files_and_what_was_withheld() {
        assertThat(NotificationText.describeFiles(2, 1)).isEqualTo("2 pictures, 1 video");
        assertThat(NotificationText.describeFiles(1, 0)).isEqualTo("1 picture");
        assertThat(NotificationText.describeFiles(0, 1)).isEqualTo("1 video");
        assertThat(NotificationText.describeFiles(0, 0)).isNull();
        assertThat(NotificationText.withheld(1, 0)).isEqualTo("1 file withheld (failed scan)");
        assertThat(NotificationText.withheld(2, 3))
                .isEqualTo(
                        "2 files withheld (failed scan); 3 files withheld (could not be sanitized)");
        assertThat(NotificationText.withheld(0, 1))
                .isEqualTo("1 file withheld (could not be sanitized)");
        assertThat(NotificationText.withheld(0, 0)).isNull();
    }

    @Test
    void builds_the_files_note() {
        assertThat(NotificationText.filesNote(2, 0, false, 0, 0)).isEqualTo("2 pictures");
        assertThat(NotificationText.filesNote(1, 1, true, 0, 0))
                .isEqualTo("2 could not be stored; shown here only");
        assertThat(NotificationText.filesNote(1, 0, false, 1, 0))
                .isEqualTo("1 picture; 1 file withheld (failed scan)");
        assertThat(NotificationText.filesNote(0, 0, false, 0, 2))
                .isEqualTo("2 files withheld (could not be sanitized)");
        assertThat(NotificationText.filesNote(0, 0, false, 0, 0)).isNull();
    }

    @Test
    void titles_with_or_without_an_app_name() {
        assertThat(NotificationText.title("Acme", "bug")).isEqualTo("Acme feedback: bug");
        assertThat(NotificationText.title(null, "idea")).isEqualTo("Feedback: idea");
        assertThat(NotificationText.title("", "idea")).isEqualTo("Feedback: idea");
    }
}
