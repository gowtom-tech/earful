package dev.earful;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * Who changed a status, and why. Goes on the status-changed event, not on the report.
 *
 * @param actor e.g. {@code agent:triage-bot} or {@code person:alex}
 * @param reason a sentence
 * @param links e.g. the pull request that fixed it
 */
public record StatusChangeDetails(
        @Nullable String actor, @Nullable String reason, List<Link> links) {
    /** Copies the links. */
    public StatusChangeDetails {
        links = List.copyOf(links);
    }

    /**
     * A link about the decision.
     *
     * @param rel what it is, e.g. {@code pull-request}
     * @param href an absolute URL
     */
    public record Link(String rel, String href) {}
}
