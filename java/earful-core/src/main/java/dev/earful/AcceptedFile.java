package dev.earful;

import java.util.Arrays;
import org.jspecify.annotations.Nullable;

/**
 * A file that passed validation, held in memory until it is stored.
 *
 * @param index its zero-based position among the request's {@code files} parts
 * @param kind what its leading bytes say it is
 * @param bytes its content (sanitized once it has been through the sanitizer)
 */
public record AcceptedFile(int index, FileKind kind, byte[] bytes) {
    /** Equal when every component is, the bytes compared by content. */
    @Override
    public boolean equals(@Nullable Object other) {
        return other instanceof AcceptedFile o
                && index == o.index
                && kind == o.kind
                && Arrays.equals(bytes, o.bytes);
    }

    @Override
    public int hashCode() {
        return 31 * (31 * index + kind.hashCode()) + Arrays.hashCode(bytes);
    }

    /** The size of the bytes, not the bytes. */
    @Override
    public String toString() {
        return "AcceptedFile[index="
                + index
                + ", kind="
                + kind
                + ", bytes="
                + bytes.length
                + " bytes]";
    }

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
