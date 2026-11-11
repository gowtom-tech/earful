package dev.earful;

/**
 * A file that passed validation, held in memory until it is stored.
 *
 * @param index its zero-based position among the request's {@code files} parts
 * @param kind what its leading bytes say it is
 * @param bytes its content (sanitized once it has been through the sanitizer)
 */
public record AcceptedFile(int index, FileKind kind, byte[] bytes) {
    /** The media type it is stored as. */
    public String contentType() {
        return kind.contentType();
    }

    /** The extension of its stored name. */
    public String extension() {
        return kind.extension();
    }

    /** Whether it is a picture. */
    public boolean isImage() {
        return !kind.isVideo();
    }
}
