package dev.earful;

import java.io.IOException;
import org.junit.jupiter.api.Test;

/** Mutation fuzzing of the video sanitizers (see {@link SanitizerFuzz}). */
class VideoSanitizerFuzzTest {
    private static final FileKind[] KINDS = {FileKind.MP4, FileKind.WEBM};

    @Test
    void holds_its_properties_on_mutated_videos() {
        SanitizerFuzz.run(KINDS);
    }

    @Test
    void matches_the_typescript_results_recorded_in_earful_fuzz_diff() throws IOException {
        SanitizerFuzz.matchTypeScript(KINDS);
    }
}
