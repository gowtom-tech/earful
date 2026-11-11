package dev.earful;

import java.io.IOException;
import org.junit.jupiter.api.Test;

/** Mutation fuzzing of the picture sanitizers (see {@link SanitizerFuzz}). */
class ImageSanitizerFuzzTest {
    private static final FileKind[] KINDS = {
        FileKind.PNG, FileKind.JPEG, FileKind.GIF, FileKind.WEBP
    };

    @Test
    void holds_its_properties_on_mutated_pictures() {
        SanitizerFuzz.run(KINDS);
    }

    @Test
    void matches_the_typescript_results_recorded_in_earful_fuzz_diff() throws IOException {
        SanitizerFuzz.matchTypeScript(KINDS);
    }
}
