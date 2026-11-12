package dev.earful;

import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * Builds the CloudEvents 1.0 (structured JSON) that Earful sends, byte for byte the same as the
 * TypeScript and .NET implementations (contract/events/golden): JSON written as JavaScript's
 * JSON.stringify writes it, times as toISOString writes them. The outbox and relay know nothing of
 * these types: a delivery is an id, a type and opaque JSON.
 */
public final class ReportEvents {
    /** toISOString: UTC, always three digits of milliseconds (ISO_INSTANT drops zero millis). */
    private static final DateTimeFormatter ISO =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

    private ReportEvents() {}

    /** {@code {reportId}:{type}:{sequence}}: stable, and the idempotency key everywhere. */
    public static String eventId(UUID reportId, String type, int sequence) {
        return reportId + ":" + type + ":" + sequence;
    }

    /**
     * {@code dev.earful.report.created.v1}. The reply email is carried only when {@code
     * includeContactEmail} is set. Files are the report's stored files, never the uploads.
     *
     * @param source the CloudEvents source, e.g. the site's https URL; never empty
     * @param traceContext carried as {@code traceparent} and {@code tracestate} when well formed
     * @throws IllegalArgumentException when {@code source} is empty
     */
    public static String created(
            FeedbackReport report,
            String source,
            boolean includeContactEmail,
            @Nullable EventTraceContext traceContext) {
        Map<String, @Nullable Object> data = about(report.id());
        data.put("category", report.category());
        data.put("message", report.message());
        data.put("page", report.page());
        data.put("reporterId", report.reporterId());
        data.put("replyPossible", report.contactEmail() != null);
        data.put("createdAt", ISO.format(report.createdAt()));
        data.put("files", report.files().stream().map(ReportEvents::file).toList());
        if (includeContactEmail) {
            data.put("contactEmail", report.contactEmail());
        }
        return envelope(
                ReportEventTypes.CREATED,
                report.id(),
                1,
                source,
                report.createdAt(),
                data,
                traceContext);
    }

    /**
     * {@code dev.earful.report.status_changed.v1}. The details' actor, reason and links are left
     * out (not null) when absent, links also when empty.
     *
     * @throws IllegalArgumentException when {@code source} is empty
     */
    public static String statusChanged(
            StatusChange change, String source, @Nullable EventTraceContext traceContext) {
        UUID id = change.reportId();
        Map<String, @Nullable Object> data = about(id);
        data.put("previousStatus", change.previousStatus());
        data.put("status", change.status());
        data.put("resolution", change.resolution());
        data.put("changedAt", ISO.format(change.changedAt()));
        StatusChangeDetails details = change.details();
        if (details != null) {
            // Optional, and left out (not null) when absent, so adding them changed no event.
            putDetails(data, details);
        }
        return envelope(
                ReportEventTypes.STATUS_CHANGED,
                id,
                change.sequence(),
                source,
                change.changedAt(),
                data,
                traceContext);
    }

    /**
     * For account deletion: the same event with the reporter id and reply email set to null and no
     * files, so an event still waiting in the outbox no longer carries them. Every other member,
     * the trace context included, stays as it was. Other event types come back unchanged.
     *
     * @throws IllegalArgumentException when {@code json} is not JSON
     */
    public static String anonymize(String json) {
        if (!(EventJsonReader.parse(json) instanceof Map<?, ?> event)
                || !ReportEventTypes.CREATED.equals(event.get("type"))
                || !(event.get("data") instanceof Map<?, ?> found)) {
            return json;
        }
        @SuppressWarnings(
                "unchecked") // because: the reader makes every object a Map<String, @Nullable
        // Object>
        Map<String, @Nullable Object> data = (Map<String, @Nullable Object>) found;
        data.put("reporterId", null);
        data.put("files", List.of());
        if (data.containsKey("contactEmail")) {
            data.put("contactEmail", null);
        }
        StringBuilder out = new StringBuilder(json.length());
        write(out, event);
        return out.toString();
    }

    /** Every event's data starts with the report: its id and the short ref people quote. */
    private static Map<String, @Nullable Object> about(UUID reportId) {
        Map<String, @Nullable Object> data = new LinkedHashMap<>();
        data.put("reportId", reportId.toString());
        data.put("shortRef", reportId.toString().substring(0, 8));
        return data;
    }

    private static void putDetails(Map<String, @Nullable Object> data, StatusChangeDetails d) {
        if (d.actor() != null) {
            data.put("actor", d.actor());
        }
        if (d.reason() != null) {
            data.put("reason", d.reason());
        }
        if (!d.links().isEmpty()) {
            data.put("links", d.links().stream().map(ReportEvents::link).toList());
        }
    }

    /** A stored file as the event lists it: its key, never its bytes or the upload's name. */
    private static Map<String, Object> file(StoredFile f) {
        Map<String, Object> file = new LinkedHashMap<>();
        file.put("key", f.key());
        file.put("contentType", f.contentType());
        file.put("size", f.size());
        return file;
    }

    private static Map<String, Object> link(StatusChangeDetails.Link l) {
        Map<String, Object> link = new LinkedHashMap<>();
        link.put("rel", l.rel());
        link.put("href", l.href());
        return link;
    }

    private static String envelope(
            String type,
            UUID reportId,
            int sequence,
            String source,
            Instant time,
            Map<String, @Nullable Object> data,
            @Nullable EventTraceContext traceContext) {
        if (source.isEmpty()) {
            throw new IllegalArgumentException(
                    "Earful events need a source, e.g. the site's https URL.");
        }
        Map<String, @Nullable Object> event = new LinkedHashMap<>();
        event.put("specversion", "1.0");
        event.put("id", eventId(reportId, type, sequence));
        event.put("source", source);
        event.put("type", type);
        event.put("subject", reportId.toString());
        event.put("time", ISO.format(time));
        event.put("datacontenttype", "application/json");
        event.put("dataschema", ReportEventTypes.schemaOf(type));
        // After dataschema, before data, and only when well formed: a consumer must trust it.
        if (traceContext != null && traceContext.isValidTraceParent()) {
            event.put("traceparent", traceContext.traceParent());
            if (traceContext.isValidTraceState()) {
                event.put("tracestate", traceContext.traceState());
            }
        }
        event.put("data", data);
        StringBuilder out = new StringBuilder(512);
        write(out, event);
        return out.toString();
    }

    /**
     * JSON as JavaScript's JSON.stringify writes it, so all three languages agree byte for byte.
     */
    private static void write(StringBuilder out, @Nullable Object value) {
        if (value == null) {
            out.append("null");
        } else if (value instanceof String s) {
            string(out, s);
        } else if (value instanceof Boolean || value instanceof Long || value instanceof Integer) {
            out.append(value);
        } else if (value instanceof Map<?, ?> map) {
            object(out, map);
        } else if (value instanceof List<?> items) {
            array(out, items);
        } else if (value instanceof EventJsonReader.RawNumber number) {
            out.append(number.text());
        } else {
            throw new IllegalArgumentException(
                    "Cannot write " + value.getClass() + " as event JSON.");
        }
    }

    private static void object(StringBuilder out, Map<?, ?> map) {
        out.append('{');
        String separator = "";
        for (Map.Entry<?, ?> member : map.entrySet()) {
            out.append(separator);
            string(out, (String) member.getKey());
            out.append(':');
            write(out, member.getValue());
            separator = ",";
        }
        out.append('}');
    }

    private static void array(StringBuilder out, List<?> items) {
        out.append('[');
        String separator = "";
        for (Object item : items) {
            out.append(separator);
            write(out, item);
            separator = ",";
        }
        out.append(']');
    }

    private static void string(StringBuilder out, String s) {
        out.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\b' -> out.append("\\b");
                case '\f' -> out.append("\\f");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                default -> i = other(out, s, i);
            }
        }
        out.append('"');
    }

    /**
     * Appends the character at {@code i} (and its pair); returns the index of the last one used.
     */
    private static int other(StringBuilder out, String s, int i) {
        char c = s.charAt(i);
        if (Character.isHighSurrogate(c)
                && i + 1 < s.length()
                && Character.isLowSurrogate(s.charAt(i + 1))) {
            out.append(c).append(s.charAt(i + 1));
            return i + 1;
        }
        // A control character, or a lone surrogate: well-formed JSON.stringify escapes it rather
        // than write invalid UTF-8.
        if (c < 0x20 || Character.isSurrogate(c)) {
            out.append(String.format("\\u%04x", (int) c));
        } else {
            out.append(c);
        }
        return i;
    }
}
