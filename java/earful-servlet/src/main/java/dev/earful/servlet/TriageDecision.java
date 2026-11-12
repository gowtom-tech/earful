package dev.earful.servlet;

import dev.earful.FeedbackStatus;
import dev.earful.StatusChangeDetails;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * The body of {@code POST /reports/{ref}/status}, checked field by field with the same messages as
 * the TypeScript and .NET servers: {@code status} (required), {@code resolution}, {@code actor},
 * {@code reason} and up to 10 {@code links} of {@code {rel, href}}.
 *
 * @param status the new status
 * @param resolution the resolution note, if any
 * @param details who decided, why, and links, for the status-changed event
 */
record TriageDecision(String status, @Nullable String resolution, StatusChangeDetails details) {

    /** Every message per field, or the decision. */
    sealed interface Parsed permits Valid, Invalid {}

    /** A decision to record. */
    record Valid(TriageDecision decision) implements Parsed {}

    /** Messages per field. */
    record Invalid(Map<String, List<String>> errors) implements Parsed {}

    private static final int MAX_LINKS = 10;

    /** Checks a parsed JSON object. */
    static Parsed parse(Map<?, ?> body) {
        Map<String, List<String>> errors = new LinkedHashMap<>();
        String status = string(body, "status", true, 1, 50, errors);
        if (status != null && !FeedbackStatus.isValid(status)) {
            errors.put("status", List.of("Unknown status: " + status + "."));
        }
        String resolution = string(body, "resolution", false, 0, 500, errors);
        String actor = string(body, "actor", false, 1, 200, errors);
        String reason = string(body, "reason", false, 0, 2000, errors);
        List<StatusChangeDetails.Link> links = links(body.get("links"), errors);
        if (!errors.isEmpty() || status == null) {
            return new Invalid(errors);
        }
        return new Valid(
                new TriageDecision(
                        status, resolution, new StatusChangeDetails(actor, reason, links)));
    }

    /** An optional (or required) string within length bounds; null when absent or JSON null. */
    private static @Nullable String string(
            Map<?, ?> body,
            String name,
            boolean required,
            int min,
            int max,
            Map<String, List<String>> errors) {
        Object value = body.get(name);
        if (value == null || value == Json.NULL) {
            if (required) {
                errors.put(name, List.of(name + " is required."));
            }
            return null;
        }
        if (!(value instanceof String text)) {
            errors.put(name, List.of(name + " must be a string."));
            return null;
        }
        if (text.length() < min || text.length() > max) {
            errors.put(
                    name,
                    List.of(
                            min > 0
                                    ? name + " must be " + min + " to " + max + " characters."
                                    : name + " must be at most " + max + " characters."));
        }
        return text;
    }

    /** The valid links; every invalid one is reported as {@code links[i]}. */
    private static List<StatusChangeDetails.Link> links(
            @Nullable Object value, Map<String, List<String>> errors) {
        if (value == null || value == Json.NULL) {
            return List.of();
        }
        if (!(value instanceof List<?> items) || items.size() > MAX_LINKS) {
            errors.put("links", List.of("links must be an array of at most 10 items."));
            return List.of();
        }
        List<StatusChangeDetails.Link> links = new ArrayList<>();
        for (int i = 0; i < items.size(); i++) {
            StatusChangeDetails.Link link = link(items.get(i));
            if (link == null) {
                errors.put(
                        "links[" + i + "]",
                        List.of(
                                "Each link needs a rel of 1 to 50 characters and an absolute"
                                        + " http(s) href of up to 2000."));
            } else {
                links.add(link);
            }
        }
        return links;
    }

    private static StatusChangeDetails.@Nullable Link link(@Nullable Object item) {
        if (item instanceof Map<?, ?> map
                && map.get("rel") instanceof String rel
                && map.get("href") instanceof String href
                && !rel.isEmpty()
                && rel.length() <= 50
                && !href.isEmpty()
                && href.length() <= 2000
                && isWebUrl(href)) {
            return new StatusChangeDetails.Link(rel, href);
        }
        return null;
    }

    /** An absolute http or https URL with a host. */
    private static boolean isWebUrl(String href) {
        try {
            URI uri = new URI(href);
            String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
            return ("http".equals(scheme) || "https".equals(scheme))
                    && uri.getHost() != null
                    && !uri.getHost().isEmpty();
        } catch (URISyntaxException e) {
            return false;
        }
    }
}
