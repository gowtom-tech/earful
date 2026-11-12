package dev.earful;

/** Valid files of every kind, built to match the C# SampleFiles.Create() contract. */
final class Samples {
    private Samples() {}

    static byte[] of(FileKind kind) {
        return of(kind, 64);
    }

    static byte[] of(FileKind kind, int size) {
        return Build.build(kind, Math.max(size, minimumSize(kind)), minimumSize(kind));
    }

    private static int minimumSize(FileKind kind) {
        return switch (kind) {
            case PNG -> 57;
            case JPEG -> 45;
            case GIF -> 26;
            case WEBP -> 30;
            case WEBM -> 61;
            case MP4 -> 339;
        };
    }

    static byte[] sized(FileKind kind, int size) {
        return of(kind, size);
    }

    // Lightweight structurally-valid builder mirroring Earful.Core's SampleFiles.Build
    private static final class Build {
        private Build() {}

        static byte[] build(FileKind kind, int size, int min) {
            if (size < min || (kind == FileKind.GIF && size == min + 1)) {
                throw new IllegalArgumentException(
                        "a " + kind + " sample needs at least " + min + " bytes");
            }
            if (kind == FileKind.WEBP && size % 2 == 1) {
                throw new IllegalArgumentException("WebP always has even length");
            }
            byte[] b = new byte[size];
            switch (kind) {
                case PNG -> buildPng(b, size);
                case JPEG -> buildJpeg(b, size);
                case GIF -> buildGif(b, size);
                case WEBP -> buildWebp(b, size);
                case WEBM -> buildWebm(b, size);
                case MP4 -> buildMp4(b, size);
            }
            return b;
        }

        private static void buildPng(byte[] b, int size) {
            byte[] pngHeader = new byte[] {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10, 0, 0, 0, 13};
            System.arraycopy(pngHeader, 0, b, 0, pngHeader.length);
            ascii(b, 12, "IHDR");
            byte[] ihdrData = new byte[] {0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0};
            System.arraycopy(ihdrData, 0, b, 16, ihdrData.length);
            writeBe32(b, 33, size - 57);
            ascii(b, 37, "IDAT");
            fill(b, 41, size - 16);
            ascii(b, size - 8, "IEND");
            byte[] iendCrc = new byte[] {(byte) 0xAE, (byte) 0x42, (byte) 0x60, (byte) 0x82};
            System.arraycopy(iendCrc, 0, b, size - 4, 4);
        }

        private static void buildJpeg(byte[] b, int size) {
            byte[] jfStart =
                    new byte[] {
                        (byte) 0xFF,
                        (byte) 0xD8,
                        (byte) 0xFF,
                        (byte) 0xE0,
                        0,
                        16,
                        'J',
                        'F',
                        'I',
                        'F',
                        0,
                        1,
                        1,
                        0,
                        0,
                        1,
                        0,
                        1,
                        0,
                        0
                    };
            System.arraycopy(jfStart, 0, b, 0, jfStart.length);
            byte[] soi = new byte[] {(byte) 0xFF, (byte) 0xC0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0};
            System.arraycopy(soi, 0, b, 20, soi.length);
            byte[] sos = new byte[] {(byte) 0xFF, (byte) 0xDA, 0, 8, 1, 1, 0, 0, (byte) 0x3F, 0};
            System.arraycopy(sos, 0, b, 33, sos.length);
            fill(b, 43, size - 2);
            byte[] eoi = new byte[] {(byte) 0xFF, (byte) 0xD9};
            System.arraycopy(eoi, 0, b, size - 2, 2);
        }

        private static void buildGif(byte[] b, int size) {
            ascii(b, 0, "GIF89a");
            byte[] gifData = new byte[] {1, 0, 1, 0, 0, 0, 0, 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2};
            System.arraycopy(gifData, 0, b, 6, gifData.length);
            int at = 24;
            int left = size - 26;
            while (left > 0) {
                int block = (left == 257) ? 255 : Math.min(left, 256);
                b[at] = (byte) (block - 1);
                fill(b, at + 1, at + block);
                at += block;
                left -= block;
            }
            b[size - 1] = (byte) 0x3B;
        }

        private static void buildWebp(byte[] b, int size) {
            ascii(b, 0, "RIFF");
            writeLe32(b, 4, size - 8);
            ascii(b, 8, "WEBPVP8 ");
            writeLe32(b, 16, size - 20);
            byte[] vp8data =
                    new byte[] {0x10, 0x02, 0x00, (byte) 0x9D, 0x01, (byte) 0x2A, 1, 0, 1, 0};
            System.arraycopy(vp8data, 0, b, 20, vp8data.length);
            fill(b, 30, size);
        }

        private static void buildWebm(byte[] b, int size) {
            byte[] ebmlHeader =
                    new byte[] {
                        (byte) 0x1A,
                        (byte) 0x45,
                        (byte) 0xDF,
                        (byte) 0xA3,
                        (byte) 0x87,
                        (byte) 0x42,
                        (byte) 0x82,
                        (byte) 0x84
                    };
            System.arraycopy(ebmlHeader, 0, b, 0, ebmlHeader.length);
            ascii(b, 8, "webm");
            byte[] segmentHeader =
                    new byte[] {(byte) 0x18, (byte) 0x53, (byte) 0x80, (byte) 0x67, 1};
            System.arraycopy(segmentHeader, 0, b, 12, segmentHeader.length);
            writeBe32(b, 20, size - 24);
            // Tracks: one 1x1 video track, number 1, V_VP8 (a server refuses any other codec).
            byte[] tracks =
                    new byte[] {
                        0x16,
                        0x54,
                        (byte) 0xAE,
                        0x6B,
                        (byte) 0x97,
                        (byte) 0xAE,
                        (byte) 0x95,
                        (byte) 0xD7,
                        (byte) 0x81,
                        1,
                        (byte) 0x83,
                        (byte) 0x81,
                        1,
                        (byte) 0x86,
                        (byte) 0x85,
                        0x56,
                        0x5F,
                        0x56,
                        0x50,
                        0x38,
                        (byte) 0xE0,
                        (byte) 0x86,
                        (byte) 0xB0,
                        (byte) 0x81,
                        1,
                        (byte) 0xBA,
                        (byte) 0x81,
                        1
                    };
            System.arraycopy(tracks, 0, b, 24, tracks.length);
            b[52] = (byte) 0xEC;
            b[53] = 1;
            writeBe32(b, 57, size - 61);
        }

        private static void buildMp4(byte[] b, int size) {
            // ftyp
            writeBe32(b, 0, 20);
            ascii(b, 4, "ftyp");
            ascii(b, 8, "isom");
            writeBe32(b, 12, 0x200);
            ascii(b, 16, "isom");
            // moov (310 bytes)
            writeBe32(b, 20, 310);
            ascii(b, 24, "moov");
            // trak (302 bytes)
            writeBe32(b, 28, 302);
            ascii(b, 32, "trak");
            // tkhd (92 bytes)
            writeBe32(b, 36, 92);
            ascii(b, 40, "tkhd");
            b[47] = 3;
            for (int[] entry :
                    new int[][] {
                        {84, 0x10000},
                        {100, 0x10000},
                        {116, 0x40000000},
                        {120, 0x10000},
                        {124, 0x10000}
                    }) {
                writeBe32(b, entry[0], entry[1]);
            }
            // mdia (202 bytes)
            writeBe32(b, 128, 202);
            ascii(b, 132, "mdia");
            // hdlr (33 bytes)
            writeBe32(b, 136, 33);
            ascii(b, 140, "hdlr");
            ascii(b, 152, "vide");
            // minf (161 bytes)
            writeBe32(b, 169, 161);
            ascii(b, 173, "minf");
            // stbl (153 bytes)
            writeBe32(b, 177, 153);
            ascii(b, 181, "stbl");
            // stsd (125 bytes)
            writeBe32(b, 185, 125);
            ascii(b, 189, "stsd");
            writeBe32(b, 197, 1);
            // avc1 (109 bytes)
            writeBe32(b, 201, 109);
            ascii(b, 205, "avc1");
            // avc1 fields
            writeBe16(b, 215, 1);
            writeBe16(b, 233, 1);
            writeBe16(b, 235, 1);
            writeBe32(b, 237, 0x480000);
            writeBe32(b, 241, 0x480000);
            writeBe16(b, 249, 1);
            writeBe16(b, 283, 0x18);
            writeBe16(b, 285, 0xFFFF);
            // avcC: version 1, baseline level 5.2, 4-byte NAL lengths, one SPS (16x16), no PPS
            writeBe32(b, 287, 23);
            ascii(b, 291, "avcC");
            byte[] avcC = {
                1,
                0x42,
                (byte) 0xC0,
                0x34,
                (byte) 0xFF,
                (byte) 0xE1,
                0,
                6,
                0x67,
                0x42,
                (byte) 0xC0,
                0x34,
                (byte) 0xDA,
                0x79,
                0
            };
            System.arraycopy(avcC, 0, b, 295, avcC.length);
            // stco (20 bytes)
            writeBe32(b, 310, 20);
            ascii(b, 314, "stco");
            writeBe32(b, 322, 1);
            writeBe32(b, 326, 338);
            // mdat (the rest): zeros, since it holds no samples and a sanitizer zeroes them
            writeBe32(b, 330, size - 330);
            ascii(b, 334, "mdat");
        }

        private static void ascii(byte[] b, int at, String text) {
            for (int i = 0; i < text.length() && at + i < b.length; i++) {
                b[at + i] = (byte) text.charAt(i);
            }
        }

        private static void fill(byte[] b, int from, int to) {
            for (int i = from; i < to && i < b.length; i++) {
                b[i] = (byte) (i % 251);
            }
        }

        private static void writeBe32(byte[] b, int at, int value) {
            b[at] = (byte) (value >>> 24);
            b[at + 1] = (byte) (value >>> 16);
            b[at + 2] = (byte) (value >>> 8);
            b[at + 3] = (byte) value;
        }

        private static void writeLe32(byte[] b, int at, int value) {
            b[at] = (byte) value;
            b[at + 1] = (byte) (value >>> 8);
            b[at + 2] = (byte) (value >>> 16);
            b[at + 3] = (byte) (value >>> 24);
        }

        private static void writeBe16(byte[] b, int at, int value) {
            b[at] = (byte) (value >>> 8);
            b[at + 1] = (byte) value;
        }
    }
}
