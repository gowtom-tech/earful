package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.HexFormat;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/**
 * The structural sanitizer on pictures (PNG, JPEG, GIF, WebP) against the contract's golden files
 * (contract/sanitize) and the targeted cases the .NET tests hold it to.
 */
class ImageSanitizerTest {
    static Stream<Arguments> goldenCases() {
        return GoldenCases.of(FileKind.PNG, FileKind.JPEG, FileKind.GIF, FileKind.WEBP);
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("goldenCases")
    void matches_the_golden_file(
            String name,
            String kind,
            String expect,
            boolean skipDimensionLimits,
            boolean allowMetadataTracks) {
        byte[] input = Contract.bytes("sanitize/cases/" + name + ".input");
        assertThat(FileSniffer.sniff(input)).contains(Contract.kind(kind));
        SanitizeOutcome outcome =
                StructuralSanitizer.sanitize(
                        Contract.kind(kind),
                        input,
                        FeedbackLimits.DEFAULT,
                        skipDimensionLimits,
                        allowMetadataTracks);
        if (expect.equals("ok")) {
            assertThat(outcome.error()).isNull();
            String golden =
                    HexFormat.of().formatHex(Contract.bytes("sanitize/cases/" + name + ".output"));
            assertThat(HexFormat.of().formatHex(outcome.bytes())).isEqualTo(golden);
            SanitizeOutcome again =
                    StructuralSanitizer.sanitize(
                            Contract.kind(kind),
                            outcome.bytes(),
                            FeedbackLimits.DEFAULT,
                            skipDimensionLimits,
                            allowMetadataTracks);
            assertThat(HexFormat.of().formatHex(again.bytes()))
                    .as("sanitizing twice changes nothing")
                    .isEqualTo(golden);
        } else {
            assertThat(outcome.error()).isEqualTo(expect);
            assertThat(outcome.bytes()).isNull();
        }
    }

    private static SanitizeOutcome sanitize(FileKind kind, String caseName, FeedbackLimits limits) {
        return StructuralSanitizer.sanitize(
                kind,
                Contract.bytes("sanitize/cases/" + caseName + ".input"),
                limits,
                false,
                false);
    }

    @Test
    void reports_sizes_and_frames() {
        SanitizeOutcome png = sanitize(FileKind.PNG, "png-clean", FeedbackLimits.DEFAULT);
        assertThat(List.of(png.width(), png.height(), png.frames())).containsExactly(4, 3, 1);
        assertThat(sanitize(FileKind.GIF, "gif-comments", FeedbackLimits.DEFAULT).frames())
                .isEqualTo(2);
    }

    @Test
    void enforces_custom_limits() {
        FeedbackLimits.Builder limits = FeedbackLimits.DEFAULT.toBuilder();
        assertThat(sanitize(FileKind.PNG, "png-clean", limits.maxDimension(3).build()).error())
                .isEqualTo(MessageKeys.FILE_DIMENSIONS_TOO_LARGE);
        assertThat(
                        sanitize(
                                        FileKind.PNG,
                                        "png-clean",
                                        FeedbackLimits.DEFAULT.toBuilder().maxPixels(11).build())
                                .error())
                .isEqualTo(MessageKeys.FILE_DIMENSIONS_TOO_LARGE);
        assertThat(
                        sanitize(
                                        FileKind.PNG,
                                        "png-clean",
                                        FeedbackLimits.DEFAULT.toBuilder()
                                                .maxDimension(4)
                                                .maxPixels(12)
                                                .build())
                                .isValid())
                .isTrue();
        assertThat(
                        sanitize(
                                        FileKind.GIF,
                                        "gif-comments",
                                        FeedbackLimits.DEFAULT.toBuilder().maxFrames(1).build())
                                .error())
                .isEqualTo(MessageKeys.FILE_TOO_MANY_FRAMES);
    }
}
