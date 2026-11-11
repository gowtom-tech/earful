package dev.earful;

import java.util.Arrays;

/** Valid files of every kind, from the golden corpus, padded to a size where a test needs one. */
final class Samples {
    private Samples() {}

    static byte[] of(FileKind kind) {
        return Contract.bytes(
                "sanitize/cases/"
                        + switch (kind) {
                            case PNG -> "png-clean";
                            case JPEG -> "jpeg-clean";
                            case GIF -> "gif-comments";
                            case WEBP -> "webp-clean";
                            case MP4 -> "mp4-clean";
                            case WEBM -> "webm-clean";
                        }
                        + ".input");
    }

    /**
     * A file of the kind that is exactly {@code size} bytes long, its tail zero bytes: still
     * sniffed as the kind, so size limits are checked before the structure is.
     */
    static byte[] sized(FileKind kind, int size) {
        return Arrays.copyOf(of(kind), size);
    }
}
