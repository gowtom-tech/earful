package dev.earful;

import java.util.Arrays;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * A file attached to a notification, under Earful's own name, never the visitor's.
 *
 * @param name {@code {n}.{ext}}, counting from 1
 * @param contentType its media type
 * @param bytes its sanitized content
 * @param isImage whether it is a picture
 */
public record NotificationFile(String name, String contentType, byte[] bytes, boolean isImage) {
    /** Equal when every component is, the bytes compared by content. */
    @Override
    public boolean equals(@Nullable Object other) {
        return other instanceof NotificationFile o
                && isImage == o.isImage
                && name.equals(o.name)
                && contentType.equals(o.contentType)
                && Arrays.equals(bytes, o.bytes);
    }

    @Override
    public int hashCode() {
        return Objects.hash(name, contentType, isImage) * 31 + Arrays.hashCode(bytes);
    }

    /** The size of the bytes, not the bytes. */
    @Override
    public String toString() {
        return "NotificationFile[name="
                + name
                + ", contentType="
                + contentType
                + ", bytes="
                + bytes.length
                + " bytes]";
    }
}
