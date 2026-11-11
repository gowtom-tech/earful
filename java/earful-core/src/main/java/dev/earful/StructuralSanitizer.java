package dev.earful;

import org.jspecify.annotations.Nullable;

/**
 * The structural sanitizer (docs/contract.md, "Sanitizing"): parses each accepted format just far
 * enough to cut anything after the file's proper end, drop metadata and read the declared
 * dimensions, without decoding any pixels. Its output is byte-identical to the TypeScript and .NET
 * implementations, checked against {@code contract/sanitize}.
 */
public final class StructuralSanitizer {
    private StructuralSanitizer() {}

    /**
     * Sanitizes one file. Never throws for any input: a file that cannot be walked is {@code
     * file.malformed}.
     *
     * @param kind what {@link FileSniffer} said it is
     * @param bytes the file as uploaded
     * @param limits the dimension, frame and sample limits in force
     * @param skipDimensionLimits read but do not enforce the dimension and frame limits (dangerous)
     * @param allowMetadataTracks keep MP4 timed-metadata tracks instead of refusing (dangerous)
     * @return the sanitized file and its declared size, or the refusal
     */
    public static SanitizeOutcome sanitize(
            FileKind kind,
            byte[] bytes,
            FeedbackLimits limits,
            boolean skipDimensionLimits,
            boolean allowMetadataTracks) {
        Parsed parsed;
        try {
            parsed =
                    switch (kind) {
                        case PNG -> ImageParsers.png(bytes);
                        case JPEG -> ImageParsers.jpeg(bytes);
                        case GIF -> ImageParsers.gif(bytes);
                        case WEBP -> ImageParsers.webp(bytes);
                        case MP4 ->
                                VideoParsers.mp4(
                                        bytes, allowMetadataTracks, limits.maxVideoSamples());
                        case WEBM -> VideoParsers.webm(bytes);
                    };
        } catch (MalformedFileException e) {
            // Every read is bounds-checked first; the fuzz tests hold the parsers to that.
            return SanitizeOutcome.refused(MessageKeys.FILE_MALFORMED);
        } catch (NoVideoException e) {
            return SanitizeOutcome.refused(MessageKeys.FILE_NO_VIDEO);
        }

        if (parsed.metadataTrack() && !allowMetadataTracks) {
            return SanitizeOutcome.refused(MessageKeys.FILE_METADATA_TRACK);
        }
        Sizes sizes = parsed.sizes();
        String overLimit = skipDimensionLimits ? null : overLimit(parsed, limits);
        if (overLimit != null) {
            return SanitizeOutcome.refused(overLimit);
        }
        return new SanitizeOutcome(
                parsed.bytes(),
                null,
                (int) Math.min(sizes.firstWidth(), Integer.MAX_VALUE),
                (int) Math.min(sizes.firstHeight(), Integer.MAX_VALUE),
                parsed.frames());
    }

    /** The first dimension or frame limit the declared sizes break, or null. */
    private static @Nullable String overLimit(Parsed parsed, FeedbackLimits limits) {
        Sizes sizes = parsed.sizes();
        // Any declared size over a limit: the longest side and the largest area say it.
        if (sizes.maxSide() > limits.maxDimension() || sizes.maxArea() > limits.maxPixels()) {
            return MessageKeys.FILE_DIMENSIONS_TOO_LARGE;
        }
        if (parsed.frames() > limits.maxFrames()) {
            return MessageKeys.FILE_TOO_MANY_FRAMES;
        }
        // Every frame is decoded at the canvas size: bound the total before anything decodes.
        double animation = (double) parsed.frames() * sizes.firstWidth() * sizes.firstHeight();
        return parsed.frames() > 1 && animation > limits.maxAnimationPixels()
                ? MessageKeys.FILE_ANIMATION_TOO_LARGE
                : null;
    }
}
