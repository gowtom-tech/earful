package dev.earful;

import org.jspecify.annotations.Nullable;

/**
 * Which dead deliveries to send again; a null field matches any.
 *
 * @param publisher only this publisher's
 * @param eventId only this event
 */
public record RedriveFilter(@Nullable String publisher, @Nullable String eventId) {
    /** Every dead delivery of {@code publisher}. */
    public static RedriveFilter publisher(String publisher) {
        return new RedriveFilter(publisher, null);
    }
}
