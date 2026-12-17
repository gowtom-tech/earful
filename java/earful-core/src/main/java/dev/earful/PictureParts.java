package dev.earful;

import java.io.ByteArrayOutputStream;
import org.jspecify.annotations.Nullable;

/**
 * Pieces of pictures the structural sanitizer rewrites rather than copies, because a payload can
 * hide in them: a PNG palette, GIF extensions, WebP animation frames. The same rules as {@code
 * keepPalette}, {@code gifExtension} and {@code webpFrame} in @earful-dev/core's sanitize.ts.
 */
final class PictureParts {
    private static final long VP8 = 0x56503820L; // "VP8 "
    private static final long VP8L = 0x5650384CL; // "VP8L"
    private static final long ALPH = 0x414C5048L; // "ALPH"

    private PictureParts() {}

    /**
     * Whether a PLTE is kept: an indexed picture's palette, of whole RGB entries it can use, is; a
     * truecolor picture's (only a suggestion, and room for a payload) is dropped; a grayscale
     * picture may not have one.
     *
     * @throws MalformedFileException for a palette a grayscale picture has, or one that is not
     *     whole entries or has more than the bit depth allows
     */
    static boolean keepPalette(int colorType, int bitDepth, long length) {
        if (colorType == 2 || colorType == 6) {
            return false;
        }
        if (colorType != 3 || length % 3 != 0 || length / 3 > Math.min(256, 1L << bitDepth)) {
            throw Binary.malformed();
        }
        return true;
    }

    /**
     * A GIF extension: where it ends, and what of it is kept.
     *
     * @param end where the next block starts
     * @param control a graphic control extension rewritten as its one block, held back until an
     *     image follows; null for other extensions
     * @param kept a looping extension rewritten as its one block; null when nothing is kept
     */
    record GifExtension(int end, byte @Nullable [] control, byte @Nullable [] kept) {}

    /**
     * The extension at {@code at}. A graphic control extension is one 4-byte block; the looping
     * extension keeps its one 3-byte block; everything else (comments, XMP, sub-blocks after those
     * blocks, where a payload can hide) is dropped.
     */
    static GifExtension gifExtension(byte[] b, int at) {
        int end = ImageParsers.subBlocksEnd(b, at + 2);
        int label = b[at + 1] & 0xFF;
        if (label == 0xF9) {
            if (b[at + 2] != 4) {
                throw Binary.malformed();
            }
            byte[] control = {0x21, (byte) 0xF9, 4, b[at + 3], b[at + 4], b[at + 5], b[at + 6], 0};
            return new GifExtension(end, control, null);
        }
        boolean looping =
                label == 0xFF
                        && b[at + 2] == 11
                        && (Binary.is(b, at + 3, "NETSCAPE2.0")
                                || Binary.is(b, at + 3, "ANIMEXTS1.0"));
        if (looping && b[at + 14] == 3) {
            byte[] kept = new byte[19];
            System.arraycopy(b, at, kept, 0, 18);
            return new GifExtension(end, null, kept);
        }
        return new GifExtension(end, null, null);
    }

    /**
     * An animation frame rebuilt from its 16-byte header, an optional ALPH and its VP8 or VP8L: any
     * other chunk inside it (EXIF with GPS, XMP, unknown) is dropped. Returns the whole ANMF chunk.
     *
     * @param start where the frame's data starts (after "ANMF" and its size)
     * @param size the frame's declared data size
     */
    static byte[] webpFrame(byte[] b, int start, long size) {
        if (size < 16) {
            throw Binary.malformed();
        }
        int end = (int) (start + size);
        ByteArrayOutputStream parts = new ByteArrayOutputStream();
        parts.write(b, start, 16);
        Chunk chunk = chunkAt(b, start + 16, end);
        if (Binary.u32be(b, chunk.start()) == ALPH) {
            padded(parts, b, chunk);
            chunk = chunkAt(b, chunk.next(), end);
        }
        long type = Binary.u32be(b, chunk.start());
        if (type != VP8 && type != VP8L) {
            throw Binary.malformed();
        }
        padded(parts, b, chunk);
        int length = parts.size();
        ByteArrayOutputStream frame = new ByteArrayOutputStream(8 + length);
        frame.writeBytes(
                new byte[] {
                    0x41,
                    0x4E,
                    0x4D,
                    0x46, // "ANMF"
                    (byte) length,
                    (byte) (length >>> 8),
                    (byte) (length >>> 16),
                    (byte) (length >>> 24)
                });
        frame.writeBytes(parts.toByteArray());
        return frame.toByteArray();
    }

    /**
     * A RIFF chunk inside a frame.
     *
     * @param start where its type is
     * @param dataEnd where its data ends, without the pad byte
     * @param next where the next chunk starts
     */
    private record Chunk(int start, int dataEnd, int next) {}

    /** The RIFF chunk at {@code at} within {@code end}. */
    private static Chunk chunkAt(byte[] b, int at, int end) {
        if (at + 8 > end) {
            throw Binary.malformed();
        }
        long size = Binary.u32le(b, at + 4);
        long dataEnd = at + 8L + size;
        if (dataEnd > end) {
            throw Binary.malformed();
        }
        return new Chunk(at, (int) dataEnd, (int) Math.min(dataEnd + (size & 1), end));
    }

    /** A chunk's bytes with a pad byte when odd, so the next chunk starts on an even offset. */
    private static void padded(ByteArrayOutputStream out, byte[] b, Chunk chunk) {
        out.write(b, chunk.start(), chunk.dataEnd() - chunk.start());
        if ((chunk.dataEnd() - chunk.start()) % 2 != 0) {
            out.write(0);
        }
    }
}
