package dev.earful;

import java.util.Locale;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/** Short refs: what notifications show and people quote. */
public final class ReportRef {
    private ReportRef() {}

    private static final Pattern HEX = Pattern.compile("[0-9a-f]+");

    /**
     * A short ref or id prefix, with or without dashes, in any case, as a prefix of the dashed
     * lower-case id ({@code 3F2B8C1D4E} becomes {@code 3f2b8c1d-4e}); null when it is not 1 to 32
     * hex digits.
     */
    public static @Nullable String toIdPrefix(@Nullable String value) {
        if (value == null) {
            return null;
        }
        String hex = value.strip().replace("-", "").toLowerCase(Locale.ROOT);
        if (hex.isEmpty() || hex.length() > 32 || !HEX.matcher(hex).matches()) {
            return null;
        }
        StringBuilder dashed = new StringBuilder(36);
        for (int i = 0; i < hex.length(); i++) {
            if (i == 8 || i == 12 || i == 16 || i == 20) {
                dashed.append('-');
            }
            dashed.append(hex.charAt(i));
        }
        return dashed.toString();
    }
}
