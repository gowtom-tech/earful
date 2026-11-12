package dev.earful.servlet;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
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

    // -----------------------------------------------------------------------
    // boundary()
    // -----------------------------------------------------------------------

    /**
     * The boundary a Content-Type names (quoted or not), or null when it names none or cannot be
     * parsed (an unterminated quote, an empty boundary, one longer than 70 characters).
     */
    public static @Nullable String boundary(@Nullable String contentType) {
        if (contentType == null) {
            return null;
        }
        String value;
        try {
            value = HeaderParameters.of(contentType).get("boundary");
        } catch (MalformedRequestException e) {
            return null;
        }
        if (value == null || value.isEmpty() || value.length() > 70) {
            return null;
        }
        return value;
    }

    // -----------------------------------------------------------------------
    // parse()
    // -----------------------------------------------------------------------

    /**
     * The parts of a body, in order. Parts without a form-data name are skipped.
     *
     * @throws MalformedRequestException when the body does not follow the boundary: no first
     *     delimiter, no closing one, a part without the blank line after its headers, headers over
     *     {@link #MAX_PART_HEADER_BYTES}, or more than {@link #MAX_PARTS} parts
     */
    public static List<Part> parse(byte[] body, String boundary) {
        List<Part> parts = new ArrayList<>();
        int len = body.length;
        byte[] delimBytes = ("--" + boundary).getBytes(java.nio.charset.StandardCharsets.UTF_8);
        int delimLen = delimBytes.length;

        // Find the first delimiter: either at position 0, or after CRLF
        byte[] prefix = {'\r', '\n'};
        byte closing1 = '-';
        byte closing2 = '-';

        int firstDelim = scanDelimiter(body, 0, len, prefix, delimBytes);
        if (firstDelim < 0) {
            throw new MalformedRequestException("no first delimiter");
        }

        int afterDelim = firstDelim + delimLen;
        // First delimiter must be followed by CRLF (part) or "--" (closing)
        if (isClosingAt(body, afterDelim, closing1, closing2)) {
            return parts; // closing delimiter immediately: no parts
        }
        if (afterDelim + 1 >= len || body[afterDelim] != '\r' || body[afterDelim + 1] != '\n') {
            throw new MalformedRequestException("missing CRLF after first delimiter");
        }
        int headerStart = afterDelim + 2;
        scanParts(body, parts, delimBytes, prefix, headerStart);
        return parts;
    }

    private static void scanParts(
            byte[] body,
            List<Part> parts,
            byte[] delimBytes,
            byte[] prefix,
            int initialHeaderStart) {
        int len = body.length;
        byte closing1 = '-';
        byte closing2 = '-';

        int headerStart = initialHeaderStart;
        int scanPos = headerStart;
        // Every part counts, named or not: nameless parts cost parsing too.
        int seen = 0;

        while (scanPos < len) {
            int nextDelim = scanDelimiter(body, scanPos, len, prefix, delimBytes);
            if (nextDelim < 0) {
                throw new MalformedRequestException("no closing delimiter");
            }
            int afterD = nextDelim + delimBytes.length;
            if (isClosingAt(body, afterD, closing1, closing2)) {
                int dataEnd = nextDelim - 2;
                if (!hasCrlfAt(body, dataEnd)) {
                    dataEnd = nextDelim;
                }
                countPart(++seen);
                parseOnePart(body, parts, headerStart, dataEnd);
                break;
            }
            if (!isPartDelimiterAfter(body, afterD, len)) {
                scanPos = nextDelim + delimBytes.length;
                continue;
            }
            countPart(++seen);
            parseOnePart(body, parts, headerStart, nextDelim - 2);
            headerStart = afterD + 2;
            scanPos = headerStart;
        }
    }

    private static boolean isClosingAt(byte[] body, int pos, byte b1, byte b2) {
        return pos < body.length && pos + 1 < body.length && body[pos] == b1 && body[pos + 1] == b2;
    }

    private static boolean hasCrlfAt(byte[] body, int pos) {
        return pos >= 0
                && pos < body.length
                && body[pos] == '\r'
                && pos + 1 < body.length
                && body[pos + 1] == '\n';
    }

    private static boolean isPartDelimiterAfter(byte[] body, int afterD, int len) {
        return afterD + 1 < len && body[afterD] == '\r' && body[afterD + 1] == '\n';
    }

    /**
     * Scan for CRLF-prefixed delimiter, or at position 0 without prefix. Returns the index of the
     * first byte of "--boundary", or -1.
     */
    private static int scanDelimiter(
            byte[] body, int start, int len, byte[] prefix, byte[] delimBytes) {
        if (start == 0 && startsWith(body, 0, delimBytes)) {
            return 0;
        }
        int plen = prefix.length;
        for (int i = start; i <= len - plen - delimBytes.length; i++) {
            if (body[i] == prefix[0]
                    && body[i + 1] == prefix[1]
                    && startsWith(body, i + plen, delimBytes)) {
                return i + plen;
            }
        }
        return -1;
    }

    private static void parseOnePart(byte[] body, List<Part> parts, int headerStart, int dataEnd) {
        int headerEnd = findBlankLine(body, headerStart, dataEnd);
        if (headerEnd < 0) {
            throw new MalformedRequestException("no blank line after headers");
        }
        int headerSize = headerEnd - headerStart;
        if (headerSize > MAX_PART_HEADER_BYTES) {
            throw new MalformedRequestException("headers too large");
        }
        Part parsed = parseHeadersAndData(body, headerStart, headerEnd, headerEnd, dataEnd);
        if (parsed != null) {
            parts.add(parsed);
        }
    }

    private static void countPart(int seen) {
        if (seen > MAX_PARTS) {
            throw new MalformedRequestException("too many parts");
        }
    }

    /**
     * Find the blank line (CRLF CRLF) between headers and data. Returns the index right after the
     * blank line, or -1.
     */
    private static int findBlankLine(byte[] body, int start, int dataEnd) {
        byte cr = '\r';
        byte lf = '\n';
        for (int i = start; i <= dataEnd - 3; i++) {
            if (body[i] == cr && body[i + 1] == lf && body[i + 2] == cr && body[i + 3] == lf) {
                return i + 4;
            }
        }
        return -1;
    }

    /** Parse a single part. Returns null if the part should be skipped. */
    private static @Nullable Part parseHeadersAndData(
            byte[] body, int headerStart, int headerEnd, int dataStart, int dataEnd) {
        @Nullable ContentDisposition cd = parseContentDisposition(body, headerStart, headerEnd);
        if (cd == null) {
            return null;
        }
        String name = cd.name;
        @Nullable String filename = cd.filename;
        String contentType = parseContentType(body, headerStart, headerEnd);
        int dataLen = dataEnd - dataStart;
        byte[] data = Arrays.copyOfRange(body, dataStart, dataStart + dataLen);
        return new Part(name, filename, contentType, data);
    }

    /**
     * Parse Content-Disposition and extract name (required) and filename (optional). Returns null
     * if not present or not form-data.
     */
    private static @Nullable ContentDisposition parseContentDisposition(
            byte[] body, int headerStart, int headerEnd) {
        @Nullable String header =
                parseHeaderLine(body, headerStart, headerEnd, "content-disposition");
        if (header == null) {
            return null;
        }
        if (!"form-data".equalsIgnoreCase(HeaderParameters.value(header))) {
            return null;
        }
        Map<String, String> params = HeaderParameters.of(header);
        String name = params.get("name");
        if (name == null || name.isEmpty()) {
            return null;
        }
        // filename* (RFC 5987) also makes it a file; its name is never used.
        String filename =
                params.containsKey("filename") ? params.get("filename") : params.get("filename*");
        return new ContentDisposition(name, filename);
    }

    /** Holds parsed Content-Disposition parameters. */
    private static final class ContentDisposition {
        private final String name;
        private final @Nullable String filename;

        ContentDisposition(String name, @Nullable String filename) {
            this.name = name;
            this.filename = filename;
        }
    }

    private static @Nullable String parseContentType(byte[] body, int headerStart, int headerEnd) {
        return parseHeaderLine(body, headerStart, headerEnd, "content-type");
    }

    private static @Nullable String parseHeaderLine(
            byte[] body, int headerStart, int headerEnd, String name) {
        byte[] nameBytes = name.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        int nameLen = nameBytes.length;

        for (int i = headerStart; i <= headerEnd - nameLen - 1; i++) {
            if (i > headerStart && !(body[i - 1] == '\n')) {
                continue;
            }
            if (!startsWithCI(body, i, nameBytes)) {
                continue;
            }
            int afterName = i + nameLen;
            if (afterName >= headerEnd || body[afterName] != ':') {
                continue;
            }
            String found = extractHeaderValue(body, afterName + 1, headerEnd);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    private static @Nullable String extractHeaderValue(byte[] body, int valueStart, int headerEnd) {
        int idx = valueStart;
        while (idx < headerEnd && body[idx] == ' ') {
            idx++;
        }
        int valueEnd = idx;
        while (valueEnd < headerEnd && body[valueEnd] != '\r' && body[valueEnd] != '\n') {
            valueEnd++;
        }
        return new String(body, idx, valueEnd - idx, java.nio.charset.StandardCharsets.UTF_8);
    }

    private static boolean startsWith(byte[] body, int pos, byte[] needle) {
        if (pos + needle.length > body.length) {
            return false;
        }
        for (int i = 0; i < needle.length; i++) {
            if (body[pos + i] != needle[i]) {
                return false;
            }
        }
        return true;
    }

    private static boolean startsWithCI(byte[] body, int pos, byte[] needle) {
        if (pos + needle.length > body.length) {
            return false;
        }
        for (int i = 0; i < needle.length; i++) {
            if (Character.toLowerCase((char) body[pos + i])
                    != Character.toLowerCase((char) needle[i])) {
                return false;
            }
        }
        return true;
    }
}
