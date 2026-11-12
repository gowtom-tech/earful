package dev.earful.servlet;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A multipart/form-data body (RFC 7578) read from bytes already in memory and bounded by the
 * caller. Only what the feedback endpoint needs: parts with a name, an optional file name and
 * content type, and their bytes. No dependency, no temporary files.
 */
public final class MultipartForm {
    /** The most parts a body may have; more is malformed (a feedback report has at most a few). */
    public static final int MAX_PARTS = 64;

    /** The most bytes of headers one part may have. */
    public static final int MAX_PART_HEADER_BYTES = 8 * 1024;

    private MultipartForm() {}

    /**
     * One part.
     *
     * @param name the Content-Disposition name
     * @param filename the Content-Disposition filename, or null for a text field
     * @param contentType the part's Content-Type, or null
     * @param data its bytes, exactly as sent
     */
    public record Part(
            String name, @Nullable String filename, @Nullable String contentType, byte[] data) {
        /** Whether it is a file (it has a filename, even an empty one), as ASP.NET Core decides. */
        public boolean isFile() {
            return filename != null;
        }

        /** The data as UTF-8 text. */
        public String text() {
            return new String(data, java.nio.charset.StandardCharsets.UTF_8);
        }
    }

    /**
     * The boundary a Content-Type names (quoted or not), or null when it names none or cannot be
     * parsed (an unterminated quote, an empty boundary, one longer than 70 characters).
     */
    public static @Nullable String boundary(@Nullable String contentType) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /**
     * The parts of a body, in order. Parts without a form-data name are skipped.
     *
     * @throws MalformedRequestException when the body does not follow the boundary: no first
     *     delimiter, no closing one, a part without the blank line after its headers, headers over
     *     {@link #MAX_PART_HEADER_BYTES}, or more than {@link #MAX_PARTS} parts
     */
    public static List<Part> parse(byte[] body, String boundary) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
