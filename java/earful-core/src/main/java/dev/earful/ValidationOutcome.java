package dev.earful;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * The result of validation: the normalised report, or the errors by key (in the order they were
 * found: file errors first, then message, then contactEmail).
 *
 * @param value the valid report, or null
 * @param errors problem-details error keys to their messages; empty when valid
 */
public record ValidationOutcome(@Nullable ValidSubmission value, Map<String, List<String>> errors) {
    /** Keeps the errors in order and unmodifiable. */
    public ValidationOutcome {
        errors = Collections.unmodifiableMap(new LinkedHashMap<>(errors));
    }

    /** Whether the report is valid. */
    public boolean isValid() {
        return value != null;
    }
}
