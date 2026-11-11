package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import org.jspecify.annotations.Nullable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/** docs/contract.md, "Identifiers and times". */
class ReportRefTest {
    @ParameterizedTest
    @CsvSource({
        "3f2b8c1d, 3f2b8c1d",
        "3F2B8C1D4E, 3f2b8c1d-4e",
        "' 3f2b8c1d-4e ', 3f2b8c1d-4e",
        "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e, 3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e",
        "3f2b8c1d5e6a4b7c9d0e1f2a3b4c5d6e, 3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e",
        "a, a",
        "3f2b8c1d5e6a4b7c9d0e1f2a3b4c5d6e0, ",
        "xyz, ",
        "'', ",
        "'---', ",
        ", ",
    })
    void turns_a_ref_into_a_dashed_id_prefix(@Nullable String input, @Nullable String expected) {
        assertThat(ReportRef.toIdPrefix(input)).isEqualTo(expected);
    }
}
