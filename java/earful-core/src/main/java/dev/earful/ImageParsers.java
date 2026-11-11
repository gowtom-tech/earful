package dev.earful;

/**
 * The picture parsers of the structural sanitizer: PNG, JPEG, GIF and WebP, as docs/contract.md
 * ("Sanitizing") describes them. Each returns the sanitized bytes, every declared size and the
 * frame count, or throws {@link MalformedFileException}.
 */
final class ImageParsers {
    private ImageParsers() {}

    static Parsed png(byte[] b) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    static Parsed jpeg(byte[] b) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    static Parsed gif(byte[] b) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    static Parsed webp(byte[] b) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
