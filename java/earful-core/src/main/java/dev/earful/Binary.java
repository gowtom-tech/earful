package dev.earful;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Bounds-checked reads for the parsers. Every read past the end throws {@link
 * MalformedFileException}, never an {@code IndexOutOfBoundsException}.
 */
final class Binary {
    private Binary() {}

    static MalformedFileException malformed() {
        return new MalformedFileException();
    }

    /**
     * Throws {@link MalformedFileException} unless {@code [at, at + length)} lies inside {@code b}.
     */
    static void need(byte[] b, long at, long length) {
        if (at < 0 || length < 0 || at > b.length || length > b.length - at) {
            throw malformed();
        }
    }

    static int u8(byte[] b, int i) {
        need(b, i, 1);
        return b[i] & 0xFF;
    }

    static int u16be(byte[] b, int i) {
        need(b, i, 2);
        return (b[i] & 0xFF) << 8 | (b[i + 1] & 0xFF);
    }

    static int u16le(byte[] b, int i) {
        need(b, i, 2);
        return (b[i] & 0xFF) | (b[i + 1] & 0xFF) << 8;
    }

    static int u24le(byte[] b, int i) {
        need(b, i, 3);
        return (b[i] & 0xFF) | (b[i + 1] & 0xFF) << 8 | (b[i + 2] & 0xFF) << 16;
    }

    /** An unsigned 32-bit big-endian value, as a long. */
    static long u32be(byte[] b, int i) {
        need(b, i, 4);
        return ((long) (b[i] & 0xFF) << 24)
                | (b[i + 1] & 0xFF) << 16
                | (b[i + 2] & 0xFF) << 8
                | (b[i + 3] & 0xFF);
    }

    /** An unsigned 32-bit little-endian value, as a long. */
    static long u32le(byte[] b, int i) {
        need(b, i, 4);
        return ((long) (b[i + 3] & 0xFF) << 24)
                | (b[i + 2] & 0xFF) << 16
                | (b[i + 1] & 0xFF) << 8
                | (b[i] & 0xFF);
    }

    /** Whether the ASCII {@code text} is at {@code at} (false when it does not fit). */
    static boolean is(byte[] b, int at, String text) {
        if (at < 0 || at > b.length - text.length()) {
            return false;
        }
        for (int i = 0; i < text.length(); i++) {
            if (b[at + i] != (byte) text.charAt(i)) {
                return false;
            }
        }
        return true;
    }

    /** Four bytes as Latin-1 text (a chunk type, box type or FourCC). */
    static String fourCc(byte[] b, int i) {
        need(b, i, 4);
        return new String(b, i, 4, StandardCharsets.ISO_8859_1);
    }

    /** Output built from slices of the input and new bytes. */
    static final class Out {
        private final ByteArrayOutputStream buffer;

        Out(int sizeHint) {
            buffer = new ByteArrayOutputStream(Math.max(16, sizeHint));
        }

        Out slice(byte[] b, int start, int end) {
            need(b, start, (long) end - start);
            buffer.write(b, start, end - start);
            return this;
        }

        Out bytes(byte... b) {
            buffer.writeBytes(b);
            return this;
        }

        Out u32be(long v) {
            return bytes((byte) (v >>> 24), (byte) (v >>> 16), (byte) (v >>> 8), (byte) v);
        }

        int size() {
            return buffer.size();
        }

        byte[] toByteArray() {
            return buffer.toByteArray();
        }
    }
}
