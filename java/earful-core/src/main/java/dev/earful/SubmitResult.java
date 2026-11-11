package dev.earful;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** What a submission came to. */
public sealed interface SubmitResult {
    /**
     * Stored (or a honeypot hit, answered the same way).
     *
     * @param id what the visitor can quote
     */
    record Accepted(UUID id) implements SubmitResult {}

    /**
     * Refused with problem-details errors.
     *
     * @param errors error keys to messages, in order
     */
    record Invalid(Map<String, List<String>> errors) implements SubmitResult {
        /** Keeps the order, unmodifiable. */
        public Invalid {
            errors = Collections.unmodifiableMap(new LinkedHashMap<>(errors));
        }
    }
}
