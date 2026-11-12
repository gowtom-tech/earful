package dev.earful;

import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * The W3C trace context an event carries (CloudEvents' distributed tracing extension), so a
 * consumer can join the trace of the work that produced it. A malformed traceparent is left off the
 * event together with its tracestate; a malformed tracestate is left off alone (docs/events.md).
 *
 * @param traceParent the W3C trace-parent header: {@code 00-{trace id}-{span id}-{flags}},
 *     lowercase hex, trace and span ids not all zeros
 * @param traceState the W3C trace-state header, when there is one: 1 to 512 printable ASCII
 *     characters
 */
public record EventTraceContext(String traceParent, @Nullable String traceState) {
    // matches() checks the whole string, so a trailing newline is refused too.
    private static final Pattern TRACE_PARENT =
            Pattern.compile("00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}");

    /** Whether the traceparent is well formed (and so goes on the event). */
    boolean isValidTraceParent() {
        return TRACE_PARENT.matcher(traceParent).matches();
    }

    /** Whether the tracestate is well formed (and so goes on the event, with the traceparent). */
    boolean isValidTraceState() {
        String state = traceState;
        return state != null
                && !state.isEmpty()
                && state.length() <= 512
                && state.chars().allMatch(c -> c >= 0x20 && c <= 0x7e);
    }
}
