package dev.earful;

import org.jspecify.annotations.Nullable;

/** Short refs: what notifications show and people quote. */
public final class ReportRef {
    private ReportRef() {}

    /**
     * A short ref or id prefix, with or without dashes, in any case, as a prefix of the dashed
     * lower-case id ({@code 3F2B8C1D4E} becomes {@code 3f2b8c1d-4e}); null when it is not 1 to 32
     * hex digits.
     */
    public static @Nullable String toIdPrefix(@Nullable String value) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
