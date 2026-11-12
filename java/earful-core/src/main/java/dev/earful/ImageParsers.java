package dev.earful;

import java.util.Set;

/**
 * The picture parsers of the structural sanitizer: PNG, JPEG, GIF and WebP, as docs/contract.md
 * ("Sanitizing") describes them. Each returns the sanitized bytes, every declared size and the
 * frame count, or throws {@link MalformedFileException}.
 */
final class ImageParsers {
    private ImageParsers() {}

    // ---- PNG ---------------------------------------------------------------

    private static final Set<String> PNG_CRITICAL = Set.of("IHDR", "PLTE", "IDAT", "IEND");
    private static final Set<String> PNG_KEEP =
            Set.of(
                    "tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "cLLI", "bKGD",
                    "pHYs", "acTL", "fcTL", "fdAT");

    private static final byte[] PNG_IEND = {
        0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, (byte) 0xAE, (byte) 0x42, (byte) 0x60, (byte) 0x82
    };

    /** Chunks whose length the PNG specification fixes, or -1 for variable. */
    private static long pngFixedLength(String type) {
        return switch (type) {
            case "cHRM" -> 32;
            case "gAMA" -> 4;
            case "sRGB" -> 1;
            case "cICP" -> 4;
            case "mDCV" -> 24;
            case "cLLI" -> 8;
            case "pHYs" -> 9;
            case "acTL" -> 8;
            case "fcTL" -> 26;
            default -> -1;
        };
    }

    /**
     * Whether a kept ancillary chunk has exactly the length the specification gives it, so that
     * nothing else (a ZIP, a script) can ride inside it.
     */
    private static boolean pngChunkFits(
            byte[] b, String type, int data, long length, int colorType) {
        long fixedLength = pngFixedLength(type);
        if (fixedLength >= 0) {
            return length == fixedLength;
        }
        return switch (type) {
            case "sBIT" -> {
                int len =
                        switch (colorType) {
                            case 0 -> 1;
                            case 2, 3 -> 3;
                            case 4 -> 2;
                            case 6 -> 4;
                            default -> -1;
                        };
                yield length == len;
            }
            case "bKGD" -> {
                int len =
                        switch (colorType) {
                            case 0, 4 -> 2;
                            case 2, 6 -> 6;
                            case 3 -> 1;
                            default -> -1;
                        };
                yield length == len;
            }
            case "tRNS" ->
                    switch (colorType) {
                        case 0 -> length == 2;
                        case 2 -> length == 6;
                        case 3 -> length >= 1 && length <= 256;
                        default -> false;
                    };
            case "iCCP" -> {
                // A 1-79 byte name, a NUL, compression method 0, then compressed profile.
                int nul = -1;
                int limit = (int) Math.min(length, 80L);
                for (int i = 0; i < limit; i++) {
                    if (b[data + i] == 0) {
                        nul = i;
                        break;
                    }
                }
                yield nul >= 1 && nul + 2 < length && b[data + nul + 1] == 0;
            }
            case "fdAT" -> length >= 4;
            default -> false;
        };
    }

    private static boolean isLetter(byte c) {
        return (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A);
    }

    /** PNG parser: walk chunks to IEND, keep critical + approved ancillary chunks. */
    static Parsed png(byte[] b) {
        Binary.Out out = new Binary.Out(16);
        out.slice(b, 0, 8);
        long pos = 8;
        long width = 0;
        long height = 0;
        boolean seenHeader = false;
        boolean seenData = false;
        int frames = 0;
        int colorType = 0;
        int bitDepth = 0;

        for (; ; ) {
            if (pos + 8 > b.length) {
                throw Binary.malformed();
            }
            int p = (int) pos;
            long length = Binary.u32be(b, p);
            if (length > 0x7FFFFFFFL) {
                throw Binary.malformed();
            }
            for (int i = 4; i < 8; i++) {
                if (!isLetter(b[p + i])) {
                    throw Binary.malformed();
                }
            }
            String type = Binary.fourCc(b, p + 4);
            long end = pos + 12 + length;
            if (end > b.length) {
                throw Binary.malformed();
            }

            if (!seenHeader) {
                if (!"IHDR".equals(type) || length != 13) {
                    throw Binary.malformed();
                }
                width = Binary.u32be(b, p + 8);
                height = Binary.u32be(b, p + 12);
                if (width == 0 || height == 0) {
                    throw Binary.malformed();
                }
                colorType = b[p + 17] & 0xFF;
                bitDepth = b[p + 16] & 0xFF;
                seenHeader = true;
            } else if ("IHDR".equals(type)) {
                throw Binary.malformed();
            }

            if ("IEND".equals(type)) {
                out.bytes(PNG_IEND);
                break;
            }

            if ("PLTE".equals(type)) {
                if (PictureParts.keepPalette(colorType, bitDepth, length)) {
                    out.slice(b, p, (int) end);
                }
            } else if (PNG_CRITICAL.contains(type)) {
                if ("IDAT".equals(type)) {
                    seenData = true;
                }
                out.slice(b, p, (int) end);
            } else if ((b[p + 4] & 0xFF) < 0x61) {
                // Unknown critical chunk
                throw Binary.malformed();
            } else if (PNG_KEEP.contains(type) && pngChunkFits(b, type, p + 8, length, colorType)) {
                if ("fcTL".equals(type)) {
                    long fw = Binary.u32be(b, p + 12);
                    long fh = Binary.u32be(b, p + 16);
                    long fx = Binary.u32be(b, p + 20);
                    long fy = Binary.u32be(b, p + 24);
                    if (fw == 0 || fh == 0 || fx + fw > width || fy + fh > height) {
                        throw Binary.malformed();
                    }
                    frames++;
                }
                out.slice(b, p, (int) end);
            }

            pos = end;
        }

        if (!seenData) {
            throw Binary.malformed();
        }
        Sizes sizes = new Sizes();
        sizes.add(width, height);
        return new Parsed(out.toByteArray(), sizes, Math.max(frames, 1));
    }

    // ---- JPEG --------------------------------------------------------------

    private static final int MAX_JPEG_SCANS = 100;

    private static boolean isStartOfFrame(int m) {
        return m >= 0xC0 && m <= 0xCF && m != 0xC4 && m != 0xC8 && m != 0xCC;
    }

    private static boolean isTable(int m) {
        return m == 0xC4 || m == 0xCC || (m >= 0xDB && m <= 0xDF);
    }

    /** EXIF orientation in an APP1 payload, or 0. */
    private static int exifOrientation(byte[] b, int start, int end) {
        int tiff = start + 6;
        if (tiff + 8 > end) {
            return 0;
        }
        boolean little = (b[tiff] == 0x49 && b[tiff + 1] == 0x49);
        boolean big = (b[tiff] == 0x4D && b[tiff + 1] == 0x4D);
        if (!little && !big) {
            return 0;
        }

        if (little) {
            if (Binary.u16le(b, tiff + 2) != 42) {
                return 0;
            }
            long ifd = tiff + Binary.u32le(b, tiff + 4);
            if (ifd + 2 > end || ifd < start) {
                return 0;
            }
            int count = Binary.u16le(b, (int) ifd);
            for (int i = 0; i < count; i++) {
                int entry = (int) ifd + 2 + (i * 12);
                if (entry + 12 > end) {
                    return 0;
                }
                if (Binary.u16le(b, entry) == 0x0112
                        && Binary.u16le(b, entry + 2) == 3
                        && Binary.u32le(b, entry + 4) == 1) {
                    int value = Binary.u16le(b, entry + 8);
                    return value >= 2 && value <= 8 ? value : 0;
                }
            }
        } else {
            if (Binary.u16be(b, tiff + 2) != 42) {
                return 0;
            }
            long ifd = tiff + Binary.u32be(b, tiff + 4);
            if (ifd + 2 > end || ifd < start) {
                return 0;
            }
            int count = Binary.u16be(b, (int) ifd);
            for (int i = 0; i < count; i++) {
                int entry = (int) ifd + 2 + (i * 12);
                if (entry + 12 > end) {
                    return 0;
                }
                if (Binary.u16be(b, entry) == 0x0112
                        && Binary.u16be(b, entry + 2) == 3
                        && Binary.u32be(b, entry + 4) == 1) {
                    int value = Binary.u16be(b, entry + 8);
                    return value >= 2 && value <= 8 ? value : 0;
                }
            }
        }
        return 0;
    }

    /** APP1 with only the orientation: "Exif\0\0", big-endian TIFF, one IFD entry. */
    private static byte[] orientationSegment(int orientation) {
        return new byte[] {
            (byte) 0xFF,
            (byte) 0xE1,
            0x00,
            0x22,
            0x45,
            0x78,
            0x69,
            0x66,
            0x00,
            0x00,
            0x4D,
            0x4D,
            0x00,
            0x2A,
            0x00,
            0x00,
            0x00,
            0x08,
            0x00,
            0x01,
            0x01,
            0x12,
            0x00,
            0x03,
            0x00,
            0x00,
            0x00,
            0x01,
            0x00,
            (byte) orientation,
            0x00,
            0x00,
            0x00,
            0x00,
            0x00,
            0x00
        };
    }

    /** JPEG parser: walk segments to EOI, keep picture-decoding segments. */
    static Parsed jpeg(byte[] b) {
        Binary.Out body = new Binary.Out(16);
        // Record where the first kept part ended (APP0 wants to be first in output).
        int firstEnd = -1;
        boolean firstIsApp0 = false;

        long pos = 2;
        long width = 0;
        long height = 0;
        boolean seenFrame = false;
        boolean seenScan = false;
        int scans = 0;
        int orientation = 0;

        for (; ; ) {
            if (pos + 2 > b.length || b[(int) pos] != (byte) 0xFF) {
                throw Binary.malformed();
            }
            int marker = b[(int) pos + 1] & 0xFF;
            if (marker == 0xFF) {
                pos++;
                continue;
            }
            if (marker == 0xD9) {
                break;
            }
            if (marker == 0xD8) {
                throw Binary.malformed();
            }
            if ((marker >= 0xD0 && marker <= 0xD7) || marker == 0x01) {
                body.slice(b, (int) pos, (int) pos + 2);
                if (firstEnd < 0) {
                    firstEnd = body.size();
                    firstIsApp0 = false;
                }
                pos += 2;
                continue;
            }

            if (pos + 4 > b.length) {
                throw Binary.malformed();
            }
            int length = Binary.u16be(b, (int) pos + 2);
            if (length < 2) {
                throw Binary.malformed();
            }
            long end = pos + 2 + length;
            if (end > b.length) {
                throw Binary.malformed();
            }
            int payload = (int) pos + 4;

            if (marker == 0xE0) {
                // JFIF: only a real JFIF header, rewritten without its thumbnail.
                if (Binary.is(b, payload, "JFIF\0") && length >= 16) {
                    body.slice(b, (int) pos, (int) pos + 2);
                    body.bytes((byte) 0x00, (byte) 0x10);
                    body.slice(b, payload, payload + 12);
                    body.bytes((byte) 0x00, (byte) 0x00);
                    if (firstEnd < 0) {
                        firstEnd = body.size();
                        firstIsApp0 = true;
                    }
                }
            } else if (marker == 0xE1) {
                if (orientation == 0 && Binary.is(b, payload, "Exif\0\0") && payload + 6 <= end) {
                    orientation = exifOrientation(b, payload, (int) end);
                }
            } else if (marker == 0xE2) {
                if (Binary.is(b, payload, "ICC_PROFILE\0") && payload + 12 <= end) {
                    body.slice(b, (int) pos, (int) end);
                    if (firstEnd < 0) {
                        firstEnd = body.size();
                        firstIsApp0 = false;
                    }
                }
            } else if (marker == 0xEE) {
                if (Binary.is(b, payload, "Adobe") && length == 14) {
                    body.slice(b, (int) pos, (int) end);
                    if (firstEnd < 0) {
                        firstEnd = body.size();
                        firstIsApp0 = false;
                    }
                }
            } else if ((marker >= 0xE3 && marker <= 0xEF) || marker == 0xFE) {
                // Other application segments and comments: dropped.
            } else if (isStartOfFrame(marker)) {
                if (seenFrame || length < 8) {
                    throw Binary.malformed();
                }
                height = Binary.u16be(b, payload + 1);
                width = Binary.u16be(b, payload + 3);
                if (width == 0 || height == 0) {
                    throw Binary.malformed();
                }
                seenFrame = true;
                body.slice(b, (int) pos, (int) end);
                if (firstEnd < 0) {
                    firstEnd = body.size();
                    firstIsApp0 = false;
                }
            } else if (isTable(marker)) {
                body.slice(b, (int) pos, (int) end);
                if (firstEnd < 0) {
                    firstEnd = body.size();
                    firstIsApp0 = false;
                }
            } else if (marker == 0xDA) {
                if (!seenFrame) {
                    throw Binary.malformed();
                }
                seenScan = true;
                if (++scans > MAX_JPEG_SCANS) {
                    throw Binary.malformed();
                }
                int i = (int) end;
                for (; ; ) {
                    if (i + 1 >= b.length) {
                        throw Binary.malformed();
                    }
                    if (b[i] == (byte) 0xFF) {
                        int next = b[i + 1] & 0xFF;
                        if (next == 0x00 || (next >= 0xD0 && next <= 0xD7)) {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i++;
                }
                body.slice(b, (int) pos, i);
                if (firstEnd < 0) {
                    firstEnd = body.size();
                    firstIsApp0 = false;
                }
                pos = i;
                continue;
            } else {
                throw Binary.malformed();
            }

            pos = end;
        }

        if (!seenScan) {
            throw Binary.malformed();
        }

        byte[] keptBytes = body.toByteArray();
        int split = orientation != 0 && firstIsApp0 && firstEnd >= 0 ? firstEnd : 0;
        byte[] exif = orientation != 0 ? orientationSegment(orientation) : new byte[0];
        byte[] out = new byte[2 + exif.length + keptBytes.length + 2];
        out[0] = (byte) 0xFF;
        out[1] = (byte) 0xD8;
        System.arraycopy(keptBytes, 0, out, 2, split);
        System.arraycopy(exif, 0, out, 2 + split, exif.length);
        System.arraycopy(keptBytes, split, out, 2 + split + exif.length, keptBytes.length - split);
        int outLen = out.length - 2;
        out[outLen] = (byte) 0xFF;
        out[outLen + 1] = (byte) 0xD9;

        Sizes sizes = new Sizes();
        sizes.add(width, height);
        return new Parsed(out, sizes, 1);
    }

    // ---- GIF ---------------------------------------------------------------

    /** The end of the data sub-blocks starting at `at` (just past the zero terminator). */
    static int subBlocksEnd(byte[] b, int at) {
        int p = at;
        for (; ; ) {
            if (p >= b.length) {
                throw Binary.malformed();
            }
            int n = b[p] & 0xFF;
            p++;
            if (n == 0) {
                return p;
            }
            p += n;
            if (p > b.length) {
                throw Binary.malformed();
            }
        }
    }

    /** GIF parser: walk blocks to trailer, keep image data and control extensions. */
    static Parsed gif(byte[] b) {
        if (b.length < 13) {
            throw Binary.malformed();
        }
        long canvasWidth = Binary.u16le(b, 6);
        long canvasHeight = Binary.u16le(b, 8);
        Sizes sizes = new Sizes();
        sizes.add(canvasWidth, canvasHeight);
        int packed = b[10] & 0xFF;
        int gctSize = (packed & 0x80) != 0 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
        int pos = 13 + gctSize;
        if (pos > b.length) {
            throw Binary.malformed();
        }

        Binary.Out out = new Binary.Out(16);
        out.slice(b, 0, pos);
        int frames = 0;
        // A graphic control extension waiting for the image it controls; a trailing one is dropped.
        byte[] pendingControl = null;

        for (; ; ) {
            if (pos >= b.length) {
                throw Binary.malformed();
            }
            int block = b[pos] & 0xFF;

            if (block == 0x3B) {
                out.slice(b, pos, pos + 1);
                break;
            }

            if (block == 0x2C) {
                if (pendingControl != null) {
                    out.bytes(pendingControl);
                    pendingControl = null;
                }
                if (pos + 10 > b.length) {
                    throw Binary.malformed();
                }
                int fw = Binary.u16le(b, pos + 5);
                int fh = Binary.u16le(b, pos + 7);
                // A frame must lie inside the logical screen.
                if (Binary.u16le(b, pos + 1) + fw > canvasWidth
                        || Binary.u16le(b, pos + 3) + fh > canvasHeight) {
                    throw Binary.malformed();
                }
                sizes.add(fw, fh);
                int local = b[pos + 9] & 0xFF;
                int lctSize = (local & 0x80) != 0 ? 3 * (1 << ((local & 0x07) + 1)) : 0;
                int data = pos + 10 + lctSize + 1; // + LZW minimum code size
                if (data > b.length) {
                    throw Binary.malformed();
                }
                int end = subBlocksEnd(b, data);
                out.slice(b, pos, end);
                frames++;
                pos = end;
            } else if (block == 0x21) {
                if (pos + 2 > b.length) {
                    throw Binary.malformed();
                }
                PictureParts.GifExtension extension = PictureParts.gifExtension(b, pos);
                if (extension.control() != null) {
                    pendingControl = extension.control();
                } else if (extension.kept() != null) {
                    out.bytes(extension.kept());
                }
                pos = extension.end();
            } else {
                throw Binary.malformed();
            }
        }

        if (frames == 0) {
            throw Binary.malformed();
        }
        return new Parsed(out.toByteArray(), sizes, frames);
    }

    // ---- WebP --------------------------------------------------------------

    private static final long VP8 = 0x56503820L; // "VP8 "
    private static final long VP8L = 0x5650384CL; // "VP8L"
    private static final long VP8X = 0x56503858L; // "VP8X"
    private static final long ANMF = 0x414E4D46L; // "ANMF"
    private static final Set<Long> WEBP_EXTENDED_KEEP =
            Set.of(VP8X, 0x49434350L, 0x414E494DL, ANMF, 0x414C5048L, VP8, VP8L);

    /** Size from VP8 chunk (lossy). */
    private static long[] vp8Size(byte[] b, int at, long length) {
        if (length < 10
                || b[at + 3] != (byte) 0x9D
                || b[at + 4] != (byte) 0x01
                || b[at + 5] != (byte) 0x2A) {
            throw Binary.malformed();
        }
        long w = Binary.u16le(b, at + 6) & 0x3FFF;
        long h = Binary.u16le(b, at + 8) & 0x3FFF;
        if (w == 0 || h == 0) {
            throw Binary.malformed();
        }
        return new long[] {w, h};
    }

    /** Size from VP8L chunk (lossless). */
    private static long[] vp8lSize(byte[] b, int at, long length) {
        if (length < 5 || b[at] != (byte) 0x2F) {
            throw Binary.malformed();
        }
        long bits = Binary.u32le(b, at + 1);
        return new long[] {(bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1};
    }

    /** WebP parser: cut to RIFF size, keep picture chunks, drop metadata. */
    static Parsed webp(byte[] b) {
        if (b.length < 12) {
            throw Binary.malformed();
        }
        long riff = Binary.u32le(b, 4);
        if (riff < 4 || 8 + riff > b.length) {
            throw Binary.malformed();
        }
        int end = (int) (8 + riff);

        // (type, start, size) per chunk — growable arrays instead of objects.
        long[] chunkTypes = new long[3 * 16];
        long[] chunkStarts = new long[3 * 16];
        long[] chunkSizes = new long[3 * 16];
        int count = 0;
        long pos = 12;

        while (pos < end) {
            if (pos + 8 > end) {
                throw Binary.malformed();
            }
            long size = Binary.u32le(b, (int) pos + 4);
            long dataEnd = pos + 8 + size;
            if (dataEnd > end) {
                throw Binary.malformed();
            }
            if ((count + 1) * 3 > chunkTypes.length) {
                // Copied, not replaced: an animation has a chunk per frame.
                int newCap = chunkTypes.length * 2;
                chunkTypes = java.util.Arrays.copyOf(chunkTypes, newCap);
                chunkStarts = java.util.Arrays.copyOf(chunkStarts, newCap);
                chunkSizes = java.util.Arrays.copyOf(chunkSizes, newCap);
            }
            chunkTypes[count * 3] = Binary.u32be(b, (int) pos);
            chunkStarts[count * 3 + 1] = pos + 8;
            chunkSizes[count * 3 + 2] = size;
            count++;
            // A missing pad byte after the very last chunk is tolerated.
            pos = Math.min(dataEnd + (size & 1), end);
        }

        if (count == 0) {
            throw Binary.malformed();
        }

        // Capture the final arrays for use in the lambda below.
        long[] types = chunkTypes;
        long[] starts = chunkStarts;
        long[] sizes2 = chunkSizes;

        Sizes sizes = new Sizes();
        int frames = 1;
        int flags = -1;
        int type0 = (int) types[0];
        long start0 = starts[1];
        long size0 = sizes2[2];

        // "keep" predicate: for simple formats, only chunk 0; for extended, by type.
        java.util.function.IntPredicate keep;

        if (type0 == VP8) {
            long[] wh = vp8Size(b, (int) start0, size0);
            sizes.add(wh[0], wh[1]);
            keep = i -> i == 0;
        } else if (type0 == VP8L) {
            long[] wh = vp8lSize(b, (int) start0, size0);
            sizes.add(wh[0], wh[1]);
            keep = i -> i == 0;
        } else if (type0 == VP8X) {
            if (size0 < 10) {
                throw Binary.malformed();
            }
            flags = b[(int) start0] & ~0x0C;
            long canvasWidth = Binary.u24le(b, (int) start0 + 4) + 1L;
            long canvasHeight = Binary.u24le(b, (int) start0 + 7) + 1L;
            sizes.add(canvasWidth, canvasHeight);
            keep = i -> WEBP_EXTENDED_KEEP.contains(types[i * 3]);

            int animationFrames = 0;
            int stills = 0;
            for (int i = 1; i < count; i++) {
                long t = types[i * 3];
                int s = (int) starts[i * 3 + 1];
                long sz = sizes2[i * 3 + 2];
                if (t == VP8X) {
                    throw Binary.malformed();
                }
                if (t == ANMF) {
                    if (sz < 16) {
                        throw Binary.malformed();
                    }
                    long fw = Binary.u24le(b, s + 6) + 1L;
                    long fh = Binary.u24le(b, s + 9) + 1L;
                    // A frame (offsets in units of 2 pixels) must lie inside the canvas.
                    if ((Binary.u24le(b, s) * 2L) + fw > canvasWidth
                            || (Binary.u24le(b, s + 3) * 2L) + fh > canvasHeight) {
                        throw Binary.malformed();
                    }
                    sizes.add(fw, fh);
                    animationFrames++;
                } else if (t == VP8) {
                    long[] wh = vp8Size(b, s, sz);
                    sizes.add(wh[0], wh[1]);
                    stills++;
                } else if (t == VP8L) {
                    long[] wh = vp8lSize(b, s, sz);
                    sizes.add(wh[0], wh[1]);
                    stills++;
                }
            }

            if (animationFrames == 0 && stills == 0) {
                throw Binary.malformed();
            }
            frames = Math.max(animationFrames, 1);
        } else {
            throw Binary.malformed();
        }

        // Build output: RIFF, placeholder size, "WEBP", then kept chunks.
        Binary.Out out = new Binary.Out(16);
        out.slice(b, 0, 4);
        out.bytes((byte) 0, (byte) 0, (byte) 0, (byte) 0); // placeholder for RIFF size
        out.slice(b, 8, 12);

        for (int i = 0; i < count; i++) {
            if (!keep.test(i)) {
                continue;
            }
            int start = (int) starts[i * 3 + 1];
            long sz = sizes2[i * 3 + 2];
            long t = types[i * 3];

            if (t == VP8X) {
                out.slice(b, start - 8, start);
                out.bytes((byte) flags);
                out.slice(b, start + 1, start + (int) sz);
            } else if (t == ANMF) {
                // Rebuilt, so always of even size: no pad byte follows it, whatever the input's.
                out.bytes(PictureParts.webpFrame(b, start, sz));
                continue;
            } else {
                out.slice(b, start - 8, start + (int) sz);
            }
            if ((sz & 1) != 0) {
                out.bytes((byte) 0);
            }
        }

        byte[] bytes = out.toByteArray();
        // Write the corrected RIFF size (little-endian).
        int riffSize = bytes.length - 8;
        bytes[4] = (byte) riffSize;
        bytes[5] = (byte) (riffSize >> 8);
        bytes[6] = (byte) (riffSize >> 16);
        bytes[7] = (byte) (riffSize >> 24);

        return new Parsed(bytes, sizes, frames);
    }
}
