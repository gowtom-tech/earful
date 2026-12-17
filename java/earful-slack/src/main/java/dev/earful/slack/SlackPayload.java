package dev.earful.slack;

import dev.earful.FeedbackNotification;
import dev.earful.NotificationText;
import java.util.List;

/**
 * A notification as a Slack incoming-webhook body (Block Kit): a header, the visitor's message and
 * the shared fields, each capped at Slack's limits. The same message as {@code buildSlackPayload}
 * in {@code @earful-dev/slack} and {@code SlackPayload} in {@code Earful.Slack}.
 */
public final class SlackPayload {
    private static final int HEADER_MAX = 150;
    private static final int MESSAGE_MAX = 3000;
    private static final int FIELD_MAX = 2000;
    private static final int MAX_FIELDS = 10;

    private SlackPayload() {}

    /**
     * Slack treats {@code <...>} as links and mentions ({@code <!channel>}); escaping {@code &},
     * {@code <} and {@code >} makes visitor text inert.
     */
    public static String escape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }

    /**
     * The JSON body. Files cannot ride along on a webhook, so the Attachments field says so.
     *
     * @param notification the report to announce
     * @return {@code {"text": ..., "blocks": [header, message section, fields section]}}
     */
    public static String build(FeedbackNotification notification) {
        FeedbackNotification shown =
                notification.files().isEmpty()
                        ? notification
                        : new FeedbackNotification(
                                notification.reportId(),
                                notification.title(),
                                notification.category(),
                                notification.message(),
                                notification.page(),
                                notification.replyPossible(),
                                notification.reporterLabel(),
                                notification.createdAt(),
                                notification.files(),
                                notification.files().size()
                                        + " not shown here (Slack webhooks cannot carry files)");

        StringBuilder sb = new StringBuilder();
        sb.append("{\"text\":\"");
        sb.append(json(escape(notification.title())));
        sb.append("\"");
        sb.append(",\"blocks\":[");

        // header
        sb.append("{\"type\":\"header\",\"text\":{\"type\":\"plain_text\",\"text\":\"");
        sb.append(json(cap(notification.title(), HEADER_MAX)));
        sb.append("\"}}");

        // message section
        sb.append(",{\"type\":\"section\",\"text\":{\"type\":\"mrkdwn\",\"text\":\"");
        sb.append(json(cap(escape(notification.message()), MESSAGE_MAX)));
        sb.append("\"}}");

        // fields section
        sb.append(",{\"type\":\"section\",\"fields\":[");
        List<NotificationText.Field> fields = NotificationText.fields(shown);
        int count = Math.min(fields.size(), MAX_FIELDS);
        for (int i = 0; i < count; i++) {
            if (i > 0) {
                sb.append(',');
            }
            NotificationText.Field f = fields.get(i);
            sb.append("{\"type\":\"mrkdwn\",\"text\":\"");
            String raw = "*" + f.label() + "*\n" + escape(f.value());
            sb.append(json(cap(raw, FIELD_MAX)));
            sb.append('"');
            sb.append('}');
        }
        sb.append("]}]}");

        return sb.toString();
    }

    private static String cap(String value, int max) {
        return value.length() <= max ? value : value.substring(0, max - 1) + "\u2026";
    }

    /**
     * The inside of a JSON string: quotes, backslashes and control characters escaped, and
     * U+2028/U+2029 too, so the body is also safe inside a script.
     */
    private static String json(String text) {
        StringBuilder out = new StringBuilder(text.length() + 16);
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                default -> {
                    if (c < 0x20 || c == '\u2028' || c == '\u2029') {
                        out.append(String.format("\\u%04x", (int) c));
                    } else {
                        out.append(c);
                    }
                }
            }
        }
        return out.toString();
    }
}
