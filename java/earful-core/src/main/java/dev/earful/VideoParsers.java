package dev.earful;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * The video parsers of the structural sanitizer: MP4 and WebM, as docs/contract.md ("Sanitizing")
 * describes them. Each returns the sanitized bytes, every declared size and the frame count (1), or
 * throws {@link MalformedFileException} or {@link NoVideoException}.
 */
final class VideoParsers {
    private VideoParsers() {}

    // ---------- MP4 helpers ----------

    private static final Set<String> MP4_TOP =
            Set.of(
                    "ftyp", "moov", "mdat", "free", "skip", "wide", "moof", "mfra", "styp", "sidx",
                    "ssix", "prft", "pdin", "emsg", "uuid", "meta", "udta");

    private static final Set<String> MP4_NEUTRALISE =
            Set.of("udta", "meta", "uuid", "XMP_", "\u00A9xyz", "wide", "emsg", "pdin", "sidx");

    private static final Set<String> MP4_CONTAINERS =
            Set.of(
                    "moov", "trak", "mdia", "minf", "dinf", "stbl", "edts", "mvex", "moof", "traf",
                    "mfra");

    private static final int MAX_MP4_DEPTH = 16;

    private static final Set<String> MP4_METADATA_HANDLERS = Set.of("meta", "camm");

    private static final Set<String> MP4_METADATA_ENTRIES =
            Set.of("gpmd", "camm", "mebx", "mett", "metx", "urim");

    private static final Set<String> MP4_VISUAL_ENTRIES =
            Set.of(
                    "avc1", "avc2", "avc3", "avc4", "hvc1", "hev1", "dvh1", "dvhe", "dva1", "dvav",
                    "vvc1", "vvi1", "evc1", "av01", "vp08", "vp09", "mp4v", "s263", "h263", "encv",
                    "jpeg", "mjpa", "mjpb", "mjp2", "png ", "apch", "apcn", "apcs", "apco", "ap4h",
                    "ap4x", "raw ", "2vuy", "yuv2", "cvid", "SVQ3", "dvc ", "dvcp", "vc-1", "avs3");

    private static final byte[] FREE_BYTES =
            "free".getBytes(java.nio.charset.StandardCharsets.ISO_8859_1);

    /** A box: type, start of header (including size+type bytes), and end (exclusive). */
    private static final class Mp4Box {
        final String type;
        final int start;
        final int header; // 8 or 16
        final int end;

        Mp4Box(String type, int start, int header, int end) {
            this.type = type;
            this.start = start;
            this.header = header;
            this.end = end;
        }
    }

    /** A parsed track. */
    private static final class Mp4Track {
        String handler = "";
        long tkhdW = 0;
        long tkhdH = 0;
        final List<Mp4Entry> entries = new ArrayList<>();
        @Nullable SampleSizesInfo sampleSizes = null;
        @Nullable Mp4Stsc stsc = null;
        final List<Long> chunks = new ArrayList<>();
    }

    private static final class Mp4Entry {
        final String type;
        final long w;
        final long h;

        Mp4Entry(String type, long w, long h) {
            this.type = type;
            this.w = w;
            this.h = h;
        }
    }

    private static final class SampleSizesInfo {
        final long count;
        final long constant;
        final int at;
        final int field;

        SampleSizesInfo(long count, long constant, int at, int field) {
            this.count = count;
            this.constant = constant;
            this.at = at;
            this.field = field;
        }
    }

    private static final class Mp4Stsc {
        final long count;
        final int at;

        Mp4Stsc(long count, int at) {
            this.count = count;
            this.at = at;
        }
    }

    /** State collected while walking the MP4. */
    private static final class Mp4State {
        final List<Mp4Track> tracks = new ArrayList<>();
        final List<Long> offsets = new ArrayList<>();
        long samples;
        long chunks;
        final long maxSamples;

        Mp4State(long maxSamples) {
            this.maxSamples = maxSamples;
        }
    }

    /** A run of sample bytes: start offset and end offset. */
    private static final class Mp4Run {
        final long start;
        final long end;

        Mp4Run(long start, long end) {
            this.start = start;
            this.end = end;
        }
    }

    private static MalformedFileException fail() {
        throw new MalformedFileException();
    }

    /** Read a box at pos, only looking inside [pos, limit). Returns null on OOB. */
    private static @Nullable Mp4Box readBox(byte[] b, long pos, long limit) {
        if (pos + 8 > limit) return null;
        int p = (int) pos;
        String type = Binary.fourCc(b, p + 4);
        long size = Binary.u32be(b, p);
        int header = 8;
        if (size == 1) {
            if (pos + 16 > limit) return null;
            long high = Binary.u32be(b, p + 8);
            long low = Binary.u32be(b, p + 12);
            size = high > 0x1FFFFFL ? Long.MAX_VALUE / 2 : (high << 32) + low;
            header = 16;
        } else if (size == 0) {
            size = limit - pos;
        }
        if (size < header || pos + size > limit) return null;
        return new Mp4Box(type, p, header, (int) (pos + size));
    }

    /** Neutralise (zero out) a box, optionally renaming its type to "free". */
    private static void neutralise(byte[] output, Mp4Box box, boolean rename) {
        if (rename) {
            System.arraycopy(FREE_BYTES, 0, output, box.start + 4, 4);
        }
        Arrays.fill(output, box.start + box.header, box.end, (byte) 0);
    }

    /** Read a full box's entry count and check that count entries of width fit. */
    private static int[] fullBoxEntries(byte[] output, Mp4Box box, int width) {
        int p = box.start + box.header;
        if (p + 8 > box.end) throw fail();
        long count = Binary.u32be(output, p + 4);
        if (count * (long) width > (long) box.end - p - 8) throw fail();
        return new int[] {p + 8, (int) count};
    }

    /** Walk a container box recursively (bounded by MAX_MP4_DEPTH). */
    private static void walkMp4Container(
            byte[] output,
            int start,
            int end,
            int level,
            Mp4State state,
            @Nullable Mp4Track track,
            String parent) {
        if (level > MAX_MP4_DEPTH) throw fail();
        int pos = start;
        while (pos < end) {
            Mp4Box box = readBox(output, pos, end);
            if (box == null) throw fail();
            int p = box.start + box.header;

            if (MP4_NEUTRALISE.contains(box.type)) {
                neutralise(output, box, true);
            } else if ("free".equals(box.type) || "skip".equals(box.type)) {
                neutralise(output, box, false);
            } else if ("trak".equals(box.type)) {
                Mp4Track t = new Mp4Track();
                state.tracks.add(t);
                walkMp4Container(output, p, box.end, level + 1, state, t, box.type);
            } else if (MP4_CONTAINERS.contains(box.type)) {
                walkMp4Container(output, p, box.end, level + 1, state, track, box.type);
            } else if ("tkhd".equals(box.type) && track != null) {
                if (p + 1 > box.end) throw fail();
                int at = output[p] == 1 ? p + 88 : p + 76;
                if (at + 8 > box.end) throw fail();
                long w = Binary.u32be(output, at) >> 16;
                long h = Binary.u32be(output, at + 4) >> 16;
                track.tkhdW = w;
                track.tkhdH = h;
            } else if ("hdlr".equals(box.type) && track != null && "mdia".equals(parent)) {
                if (p + 12 > box.end) throw fail();
                track.handler = Binary.fourCc(output, p + 8);
            } else if ("stsd".equals(box.type) && track != null) {
                int[] fc = fullBoxEntries(output, box, 8);
                int q = fc[0];
                for (int i = 0; i < fc[1]; i++) {
                    Mp4Box entry = readBox(output, q, box.end);
                    if (entry == null) throw fail();
                    boolean visual = (entry.end - entry.start) >= entry.header + 28;
                    long w = visual ? Binary.u16be(output, entry.start + entry.header + 24) : 0;
                    long h = visual ? Binary.u16be(output, entry.start + entry.header + 26) : 0;
                    track.entries.add(new Mp4Entry(entry.type, w, h));
                    q = entry.end;
                }
            } else if ("stsz".equals(box.type) && track != null) {
                if (p + 12 > box.end) throw fail();
                long constant = Binary.u32be(output, p + 4);
                long count = Binary.u32be(output, p + 8);
                if (constant == 0 && count * 4L > (long) box.end - p - 12) throw fail();
                state.samples += count;
                if (state.samples > state.maxSamples) throw fail();
                track.sampleSizes = new SampleSizesInfo(count, constant, p + 12, 32);
            } else if ("stz2".equals(box.type) && track != null) {
                if (p + 12 > box.end) throw fail();
                int field = output[p + 7] & 0xFF;
                long count = Binary.u32be(output, p + 8);
                if ((field != 4 && field != 8 && field != 16)
                        || ((count * field) + 7) / 8 > (long) box.end - p - 12) throw fail();
                state.samples += count;
                if (state.samples > state.maxSamples) throw fail();
                track.sampleSizes = new SampleSizesInfo(count, 0, p + 12, field);
            } else if ("stsc".equals(box.type) && track != null) {
                int[] fc = fullBoxEntries(output, box, 12);
                track.stsc = new Mp4Stsc(fc[1], fc[0]);
            } else if ("stco".equals(box.type)) {
                int[] fc = fullBoxEntries(output, box, 4);
                state.chunks += fc[1];
                if (state.chunks > state.maxSamples) throw fail();
                for (int i = 0; i < fc[1]; i++) {
                    long offset = Binary.u32be(output, fc[0] + i * 4);
                    state.offsets.add(offset);
                    if (track != null) track.chunks.add(offset);
                }
            } else if ("co64".equals(box.type)) {
                int[] fc = fullBoxEntries(output, box, 8);
                state.chunks += fc[1];
                if (state.chunks > state.maxSamples) throw fail();
                for (int i = 0; i < fc[1]; i++) {
                    long high = Binary.u32be(output, fc[0] + i * 8);
                    long offset =
                            high > 0x1FFFFFL
                                    ? 9007199254740991L
                                    : (high << 32) + Binary.u32be(output, fc[0] + i * 8 + 4);
                    state.offsets.add(offset);
                    if (track != null) track.chunks.add(offset);
                }
            }

            pos = box.end;
        }
    }

    /** Compute where a track's samples are, as runs. Empty when the tables disagree. */
    private static Optional<List<Mp4Run>> trackRuns(byte[] output, Mp4Track t, long mdatBytes) {
        SampleSizesInfo sizes = t.sampleSizes;
        if (sizes == null || sizes.count == 0) return Optional.of(List.of());
        Mp4Stsc stsc = t.stsc;
        if (stsc == null || stsc.count <= 0 || t.chunks.isEmpty()) return Optional.empty();

        List<Mp4Run> runList = new ArrayList<>();
        long sample = 0;
        long total = 0;

        for (int e = 0; e < stsc.count; e++) {
            long firstChunk = Binary.u32be(output, stsc.at + e * 12);
            long perChunk = Binary.u32be(output, stsc.at + e * 12 + 4);
            long nextFirst =
                    e + 1 < stsc.count
                            ? Binary.u32be(output, stsc.at + (e + 1) * 12)
                            : t.chunks.size() + 1;
            if (firstChunk < 1 || nextFirst <= firstChunk || firstChunk > t.chunks.size())
                return Optional.empty();

            for (long c = firstChunk; c < nextFirst && c <= t.chunks.size(); c++) {
                if (perChunk > sizes.count - sample) return Optional.empty();
                long length;
                try {
                    if (sizes.field == 32 && sizes.constant != 0) {
                        length = checkedMul(sizes.constant, perChunk);
                        if (length == -1) return Optional.empty(); // overflow
                    } else {
                        length = 0;
                        for (long k = 0; k < perChunk; k++) {
                            length += sizeOf(output, sizes, sample + k);
                        }
                    }
                    total += length;
                } catch (ArithmeticException e2) {
                    return Optional.empty();
                }

                sample += perChunk;
                if (total > mdatBytes) return Optional.empty();
                runList.add(
                        new Mp4Run(
                                t.chunks.get((int) (c - 1)), t.chunks.get((int) (c - 1)) + length));
            }
        }

        return sample == sizes.count ? Optional.of(runList) : Optional.empty();
    }

    private static long checkedMul(long a, long b) {
        if (a == 0 || b == 0) return 0;
        if (a > 0 && b > 0) {
            if (a > Long.MAX_VALUE / b) return -1;
        }
        return a * b;
    }

    private static long sizeOf(byte[] output, SampleSizesInfo sizes, long i) {
        return switch (sizes.field) {
            case 32 -> Binary.u32be(output, sizes.at + (int) (i * 4));
            case 16 -> Binary.u16be(output, sizes.at + (int) (i * 2));
            case 8 -> output[sizes.at + (int) i] & 0xFF;
            default -> {
                int nibbles = output[sizes.at + (int) (i >> 1)] & 0xFF;
                yield i % 2 == 0 ? nibbles >> 4 : nibbles & 0x0F;
            }
        };
    }

    /** Find last run index whose start <= at, or -1. */
    private static int lastStartingAtOrBefore(long[] starts, long at) {
        int lo = 0;
        int hi = starts.length;
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (starts[mid] <= at) lo = mid + 1;
            else hi = mid;
        }
        return lo - 1;
    }

    /** Zero metadata samples in place. Returns false if can't do it. */
    private static boolean zeroMetadataSamples(
            byte[] output,
            List<Mp4Box> boxes,
            boolean[] kept,
            List<Mp4Track> tracks,
            List<Mp4Track> metadata) {
        // No fragments
        for (Mp4Box box : boxes) {
            if ("moof".equals(box.type)) return false;
        }

        long[][] regions = new long[boxes.size()][];
        int regionCount = 0;
        long mdatBytes = 0;
        for (int i = 0; i < boxes.size(); i++) {
            Mp4Box box = boxes.get(i);
            if ("mdat".equals(box.type) && kept[i]) {
                long dataStart = (long) box.start + box.header;
                regions[regionCount] = new long[] {dataStart, box.end};
                mdatBytes += box.end - dataStart;
                regionCount++;
            }
        }
        long[][] regionsTrimmed = Arrays.copyOf(regions, regionCount);
        long[] regionStarts = new long[regionCount];
        for (int i = 0; i < regionCount; i++) regionStarts[i] = regionsTrimmed[i][0];

        // Every run of every video and sound track, however many: a cap here would let a
        // metadata run overlap media unnoticed.
        List<long[]> media = new ArrayList<>();
        for (Mp4Track t : tracks) {
            if (!"vide".equals(t.handler) && !"soun".equals(t.handler)) continue;
            Optional<List<Mp4Run>> runs = trackRuns(output, t, mdatBytes);
            if (runs.isEmpty()) return false;
            for (Mp4Run r : runs.get()) {
                if (r.end <= r.start) continue;
                if (!inside(regionsTrimmed, regionStarts, r.start, r.end)) return false;
                media.add(new long[] {r.start, r.end});
            }
        }
        long[][] mediaTrimmed = media.toArray(new long[0][]);
        int mediaCount = mediaTrimmed.length;

        // Sort media by start
        Arrays.sort(mediaTrimmed, (a, b) -> Long.compare(a[0], b[0]));
        long[][] merged = new long[mediaCount][];
        int mergedCount = 0;
        for (int mi = 0; mi < mediaCount; mi++) {
            long[] s = mediaTrimmed[mi];
            if (mergedCount > 0 && s[0] <= merged[mergedCount - 1][1]) {
                merged[mergedCount - 1][1] = Math.max(merged[mergedCount - 1][1], s[1]);
            } else {
                merged[mergedCount] = new long[] {s[0], s[1]};
                mergedCount++;
            }
        }
        long[][] mergedTrimmed = Arrays.copyOf(merged, mergedCount);
        long[] mergedStarts = new long[mergedCount];
        for (int i = 0; i < mergedCount; i++) mergedStarts[i] = mergedTrimmed[i][0];

        // Every run of every metadata track: a GoPro writes one GPMF chunk a second.
        List<long[]> toZero = new ArrayList<>();
        for (Mp4Track t : metadata) {
            Optional<List<Mp4Run>> runs = trackRuns(output, t, mdatBytes);
            if (runs.isEmpty()) return false;
            for (Mp4Run r : runs.get()) {
                if (r.end <= r.start) continue;
                if (!inside(regionsTrimmed, regionStarts, r.start, r.end)) return false;
                int before = lastStartingAtOrBefore(mergedStarts, r.end - 1);
                if (before >= 0 && mergedTrimmed[before][1] > r.start) return false;
                toZero.add(new long[] {r.start, r.end});
            }
        }

        for (long[] s : toZero) {
            Arrays.fill(output, (int) s[0], (int) s[1], (byte) 0);
        }
        return true;
    }

    private static boolean inside(
            long[][] regions, long[] regionStarts, long runStart, long runEnd) {
        int idx = lastStartingAtOrBefore(regionStarts, runStart);
        return idx >= 0 && runEnd <= regions[idx][1];
    }

    /**
     * MP4 parser.
     *
     * @param allowMetadataTracks keep timed-metadata samples as they are
     * @param maxVideoSamples max samples+chunks
     */
    static Parsed mp4(byte[] b, boolean allowMetadataTracks, long maxVideoSamples) {
        List<Mp4Box> boxes = new ArrayList<>();
        int pos = 0;
        while (pos + 8 <= b.length) {
            if (!MP4_TOP.contains(Binary.fourCc(b, pos + 4))) break;
            Mp4Box box = readBox(b, pos, b.length);
            if (box == null) throw fail();
            boxes.add(box);
            pos = box.end;
        }

        if (boxes.isEmpty() || !"ftyp".equals(boxes.get(0).type)) throw fail();
        boolean hasMoov = false;
        for (Mp4Box box : boxes) {
            if ("moov".equals(box.type)) {
                hasMoov = true;
                break;
            }
        }
        if (!hasMoov) throw fail();

        // Copy the valid portion of the input
        byte[] output = Arrays.copyOfRange(b, 0, pos);

        Mp4State state = new Mp4State(maxVideoSamples);

        for (Mp4Box box : boxes) {
            if (MP4_NEUTRALISE.contains(box.type)) {
                neutralise(output, box, true);
            } else if ("free".equals(box.type) || "skip".equals(box.type)) {
                neutralise(output, box, false);
            } else if (MP4_CONTAINERS.contains(box.type)) {
                walkMp4Container(output, box.start + box.header, box.end, 1, state, null, box.type);
            }
        }

        // Determine which mdat boxes are kept
        // Sorted once: rebuilding this per mdat made a file of many mdat boxes quadratic.
        long[] offsets = state.offsets.stream().mapToLong(Long::longValue).sorted().toArray();
        boolean[] kept = new boolean[boxes.size()];
        for (int i = 0; i < boxes.size(); i++) {
            Mp4Box box = boxes.get(i);
            if (!"mdat".equals(box.type)) continue;
            if (i > 0 && "moof".equals(boxes.get(i - 1).type)) {
                kept[i] = true;
                continue;
            }
            long dataStart = (long) box.start + box.header;
            int lo = 0;
            int hi = offsets.length;
            while (lo < hi) {
                int mid = (lo + hi) >>> 1;
                if (offsets[mid] < dataStart) lo = mid + 1;
                else hi = mid;
            }
            if (lo < offsets.length && offsets[lo] < box.end) {
                kept[i] = true;
            } else {
                neutralise(output, box, true);
            }
        }

        Sizes sizes = new Sizes();
        int videoTracks = 0;
        List<Mp4Track> metadata = new ArrayList<>();

        for (Mp4Track t : state.tracks) {
            // Check if metadata track
            if (MP4_METADATA_HANDLERS.contains(t.handler)
                    || t.entries.stream().anyMatch(e -> MP4_METADATA_ENTRIES.contains(e.type))) {
                metadata.add(t);
            }
            if (t.tkhdW > 0 && t.tkhdH > 0) {
                sizes.add(t.tkhdW, t.tkhdH);
            }
            for (Mp4Entry e : t.entries) {
                if (MP4_VISUAL_ENTRIES.contains(e.type) && e.w > 0 && e.h > 0) {
                    sizes.add(e.w, e.h);
                }
            }
            if (!"vide".equals(t.handler)) continue;
            videoTracks++;
            if (t.tkhdW <= 0 || t.tkhdH <= 0 || t.entries.isEmpty()) throw fail();
            for (Mp4Entry e : t.entries) {
                if (e.w == 0 || e.h == 0) throw fail();
                if (!MP4_VISUAL_ENTRIES.contains(e.type)) {
                    sizes.add(e.w, e.h);
                }
            }
        }

        if (videoTracks == 0) throw new NoVideoException();

        boolean metadataTrack =
                !metadata.isEmpty()
                        && !allowMetadataTracks
                        && !zeroMetadataSamples(output, boxes, kept, state.tracks, metadata);
        return new Parsed(output, sizes, 1, metadataTrack);
    }

    // ---------- WebM helpers ----------
    // WebM (EBML): cut to the Segment's size, or, for an unknown-size Segment (what browsers
    // record), after the last element that belongs to it; replace Tags, Attachments, Chapters and
    // Cues, and any element a player does not need inside Info, Tracks, a TrackEntry, Video, Audio
    // or a BlockGroup, with Void elements of the same length. Only DocType "webm" with VP8 or VP9
    // video and Opus or Vorbis audio: every video frame's own size is checked, because a decoder
    // allocates what the frame declares, whatever the track says.

    private static final long EBML_HEADER = 0x1A45DFA3L;
    private static final long DOC_TYPE = 0x4282L;
    private static final long SEGMENT = 0x18538067L;
    private static final long SEEK_HEAD = 0x114D9B74L;
    private static final long CLUSTER = 0x1F43B675L;
    private static final long TRACKS = 0x1654AE6BL;
    private static final long TAGS = 0x1254C367L;
    private static final long ATTACHMENTS = 0x1941A469L;
    private static final long CHAPTERS = 0x1043A770L;
    private static final long CUES = 0x1C53BB6BL;
    private static final long VOID_ID = 0xEC;
    private static final long CRC32 = 0xBF;
    private static final long INFO = 0x1549A966L;
    private static final long TITLE = 0x7BA9L;
    private static final long DATE_UTC = 0x4461L;
    private static final long TRACK_ENTRY = 0xAEL;
    private static final long TRACK_NUMBER = 0xD7L;
    private static final long TRACK_TYPE = 0x83L;
    private static final long CODEC_ID = 0x86L;
    private static final long CONTENT_ENCODINGS = 0x6D80L;
    private static final long VIDEO_ID = 0xE0L;
    private static final long PIXEL_WIDTH = 0xB0L;
    private static final long PIXEL_HEIGHT = 0xBAL;
    private static final long AUDIO = 0xE1L;
    private static final long MUXING_APP = 0x4D80L;
    private static final long WRITING_APP = 0x5741L;
    private static final long SEEK = 0x4DBBL;
    private static final long SIMPLE_BLOCK = 0xA3L;
    private static final long BLOCK_GROUP = 0xA0L;
    private static final long BLOCK = 0xA1L;
    private static final long BLOCK_DURATION = 0x9BL;
    private static final long REFERENCE_PRIORITY = 0xFAL;
    private static final long REFERENCE_BLOCK = 0xFBL;
    private static final long DISCARD_PADDING = 0x75A2L;
    private static final long ENCRYPTED_BLOCK = 0xAFL;
    private static final String VP8 = "V_VP8";

    /**
     * TimestampScale, Duration, MuxingApp, WritingApp, Title, DateUTC: the rest of Info is voided.
     */
    private static final Set<Long> INFO_CHILDREN =
            Set.of(0x2AD7B1L, 0x4489L, MUXING_APP, WRITING_APP, TITLE, DATE_UTC);

    /** A muxer name is kept, so it may be no longer than a real one. */
    private static final int MAX_MUXER_NAME = 64;

    /**
     * What a player needs from a TrackEntry: number, UID, type, flags, caches, durations,
     * languages, codec, its private data, delay and pre-roll, Video, Audio, ContentEncodings
     * (refused). The rest (Name, CodecName, BlockAdditionMapping, TrackOperation...) is voided.
     */
    private static final Set<Long> TRACK_ENTRY_CHILDREN =
            Set.of(
                    TRACK_NUMBER,
                    0x73C5L,
                    TRACK_TYPE,
                    0xB9L, // FlagEnabled
                    0x88L, // FlagDefault
                    0x55AAL,
                    0x55ABL,
                    0x55ACL,
                    0x55ADL,
                    0x55AEL,
                    0x55AFL,
                    0x9CL,
                    0x6DE7L,
                    0x6DF8L,
                    0x23E383L,
                    0x234E7AL,
                    0x55EEL,
                    0x22B59CL,
                    0x22B59DL,
                    CODEC_ID,
                    0x63A2L,
                    0x56AAL,
                    0x56BBL,
                    VIDEO_ID,
                    AUDIO,
                    CONTENT_ENCODINGS);

    /**
     * Interlacing, stereo, alpha, pixel and display sizes, crop, colour, projection, frame rate.
     */
    private static final Set<Long> VIDEO_CHILDREN =
            Set.of(
                    0x9AL,
                    0x9DL,
                    0x53B8L,
                    0x53C0L,
                    PIXEL_WIDTH,
                    PIXEL_HEIGHT,
                    0x54AAL,
                    0x54BBL,
                    0x54CCL,
                    0x54DDL,
                    0x54B0L,
                    0x54BAL,
                    0x54B2L,
                    0x54B3L,
                    0x2EB524L,
                    0x2FB523L,
                    0x2383E3L,
                    0x55B0L,
                    0x7670L);

    /** Sampling frequencies, channels, bit depth, emphasis. */
    private static final Set<Long> AUDIO_CHILDREN = Set.of(0xB5L, 0x78B5L, 0x9FL, 0x6264L, 0x52F1L);

    /** Block, BlockDuration, ReferencePriority, ReferenceBlock, DiscardPadding. */
    private static final Set<Long> BLOCK_GROUP_CHILDREN =
            Set.of(BLOCK, BLOCK_DURATION, REFERENCE_PRIORITY, REFERENCE_BLOCK, DISCARD_PADDING);

    /** Track numbers past this are refused: every implementation reads them exactly. */
    private static final long MAX_TRACK_NUMBER = 0xFFFFFFFFL;

    /**
     * EBMLVersion, EBMLReadVersion, EBMLMaxIDLength, EBMLMaxSizeLength, DocType, DocTypeVersion,
     * DocTypeReadVersion, Void, CRC-32.
     */
    private static final Set<Long> EBML_HEADER_CHILDREN =
            Set.of(0x4286L, 0x42F7L, 0x42F2L, 0x42F3L, DOC_TYPE, 0x4287L, 0x4285L, VOID_ID, CRC32);

    private static final Set<Long> SEGMENT_CHILDREN =
            Set.of(
                    SEEK_HEAD,
                    INFO,
                    TRACKS,
                    CLUSTER,
                    CUES,
                    ATTACHMENTS,
                    CHAPTERS,
                    TAGS,
                    VOID_ID,
                    CRC32);

    /**
     * Timestamp, Position, PrevSize, SimpleBlock, BlockGroup, EncryptedBlock, SilentTracks, Void,
     * CRC-32.
     */
    private static final Set<Long> CLUSTER_CHILDREN =
            Set.of(0xE7L, 0xA7L, 0xABL, 0xA3L, 0xA0L, 0xAFL, 0x5854L, VOID_ID, CRC32);

    /** SeekID (an element id, at most 4 bytes) and SeekPosition (at most 8 bytes). */
    private static final Map<Long, Long> SEEK_FIELDS = Map.of(0x53ABL, 4L, 0x53ACL, 8L);

    private static final Set<String> VIDEO_CODECS = Set.of(VP8, "V_VP9");
    private static final Set<String> AUDIO_CODECS = Set.of("A_OPUS", "A_VORBIS");

    /** An EBML element. end == 0 means unknown size. */
    private static final class WebmElement {
        final long id;
        final long start; // start of element (including id and size)
        final long data; // start of payload
        final long end; // exclusive end, 0 if unknown

        boolean hasEnd() {
            return end != 0;
        }

        WebmElement(long id, long start, long data, long end) {
            this.id = id;
            this.start = start;
            this.data = data;
            this.end = end;
        }
    }

    private static @Nullable WebmElement readElement(byte[] b, long pos, long limit) {
        if (pos >= limit) return null;
        int p = (int) pos;
        int first = b[p] & 0xFF;
        int idLength;
        if (first >= 0x80) idLength = 1;
        else if (first >= 0x40) idLength = 2;
        else if (first >= 0x20) idLength = 3;
        else if (first >= 0x10) idLength = 4;
        else return null;

        if (p + idLength >= (int) limit) return null;

        long id = 0;
        for (int i = 0; i < idLength; i++) {
            id = (id << 8) | (b[p + i] & 0xFF);
        }
        int s = p + idLength;
        int lead = b[s] & 0xFF;
        if (lead == 0) return null;

        int sizeLength = 1;
        while ((lead & (0x80 >>> (sizeLength - 1))) == 0) {
            sizeLength++;
        }
        if (s + sizeLength > (int) limit) return null;

        long value = lead & (0xFFL >>> sizeLength);
        boolean allOnes = value == (0xFFL >>> sizeLength);
        for (int i = 1; i < sizeLength; i++) {
            int octet = b[s + i] & 0xFF;
            value = (value << 8) | octet;
            if (octet != 0xFF) allOnes = false;
        }

        long data = (long) s + sizeLength;
        if (allOnes) {
            return new WebmElement(id, p, data, 0);
        } else {
            return new WebmElement(id, p, data, data + value);
        }
    }

    private static void children(
            byte[] b, WebmElement parent, java.util.function.Consumer<WebmElement> visit) {
        long end = parent.end;
        long p = parent.data;
        while (p < end) {
            WebmElement e = readElement(b, p, end);
            if (e == null || !e.hasEnd() || e.end > end) throw fail();
            visit.accept(e);
            p = e.end;
        }
    }

    private static long uint(byte[] b, WebmElement e) {
        if (e.end - e.data > 8) throw fail();
        // Read as unsigned 64-bit integer by accumulating in a mask-friendly way
        long v = 0;
        int len = (int) (e.end - e.data);
        long d = e.data;
        for (int i = 0; i < len; i++) {
            v = (v << 8) | (b[(int) (d + i)] & 0xFF);
        }
        // If the high bit is set (value >= Long.MAX_VALUE+1 when unsigned),
        // it's larger than any reasonable dimension, so saturate.
        if (len == 8 && (b[(int) d] & 0x80) != 0) return Long.MAX_VALUE;
        return v;
    }

    /**
     * A short EBML string (DocType, CodecID) without its zero padding; anything over 32 bytes is
     * none we accept.
     */
    private static String webmString(byte[] b, WebmElement e) {
        if (e.end - e.data > 32) return "";
        int start = (int) e.data;
        int end = (int) e.end;
        while (end > start && b[end - 1] == 0) end--;
        return new String(b, start, end - start, StandardCharsets.ISO_8859_1);
    }

    /**
     * A track a block may name: video frames are checked, audio frames are not.
     *
     * @param video whether it is a video track
     * @param number its TrackNumber
     * @param codec its CodecID
     */
    private record WebmTrack(boolean video, long number, String codec) {}

    private static final class WebmState {
        final Sizes sizes = new Sizes();

        /** Elements whose content is zeroed, length kept: Void, Info Title and DateUTC. */
        final List<WebmElement> zero = new ArrayList<>();

        /** Elements replaced with a Void of the same length: Tags, Attachments and Chapters. */
        final List<WebmElement> voided = new ArrayList<>();

        /**
         * The tracks by TrackNumber, once Tracks has been read: a block before then is malformed.
         */
        @Nullable Map<Long, WebmTrack> tracks;

        int videoTracks;
    }

    /**
     * Visits the children of {@code parent} a player needs ({@code known}); zeroes Voids, keeps
     * CRC-32s, and replaces anything else with a Void of the same length.
     */
    private static void webmKnownChildren(
            byte[] b,
            WebmElement parent,
            Set<Long> known,
            WebmState s,
            java.util.function.Consumer<WebmElement> visit) {
        children(
                b,
                parent,
                c -> {
                    if (c.id == VOID_ID) s.zero.add(c);
                    else if (c.id == CRC32) return;
                    else if (known.contains(c.id)) visit.accept(c);
                    else s.voided.add(c);
                });
    }

    /**
     * The EBML header holds its known fields and nothing else, and says DocType "webm" (not
     * Matroska). Each EBML field appears at most once (Void and CRC-32 aside).
     */
    private static void webmHeader(byte[] b, WebmElement header, List<WebmElement> zero) {
        String[] docType = {""};
        Set<Long> seen = new java.util.HashSet<>();
        children(
                b,
                header,
                c -> {
                    if (!EBML_HEADER_CHILDREN.contains(c.id)) throw fail();
                    if (c.id == VOID_ID) zero.add(c);
                    else if (c.id == CRC32) return;
                    // Each field once: a second DocType must not override the first.
                    if (seen.contains(c.id)) throw fail();
                    seen.add(c.id);
                    if (c.id == DOC_TYPE) docType[0] = webmString(b, c);
                });
        if (!"webm".equals(docType[0])) throw fail();
    }

    /** A SeekHead holds Seek entries of a SeekID and a SeekPosition, and nothing else. */
    private static void webmSeekHead(byte[] b, WebmElement seekHead, List<WebmElement> zero) {
        children(
                b,
                seekHead,
                seek -> {
                    if (seek.id == VOID_ID) zero.add(seek);
                    else if (seek.id != SEEK && seek.id != CRC32) throw fail();
                    if (seek.id == SEEK) children(b, seek, field -> webmSeekField(field, zero));
                });
    }

    private static void webmSeekField(WebmElement field, List<WebmElement> zero) {
        if (field.id == VOID_ID) {
            zero.add(field);
        } else if (field.id != CRC32
                && field.end - field.data > SEEK_FIELDS.getOrDefault(field.id, -1L)) {
            throw fail();
        }
    }

    /**
     * Reads Tracks: every TrackEntry is a video track (TrackType 1 or a Video element) in VP8 or
     * VP9, with a non-zero PixelWidth and PixelHeight, or an audio track in Opus or Vorbis; none
     * may have ContentEncodings (compressed or encrypted frames would hide their headers).
     */
    private static void webmTracks(byte[] b, WebmElement tracks, WebmState s) {
        if (s.tracks != null) throw fail();
        Map<Long, WebmTrack> declared = new HashMap<>();
        webmKnownChildren(
                b,
                tracks,
                Set.of(TRACK_ENTRY),
                s,
                entry -> {
                    WebmTrack t = webmTrackEntry(b, entry, s);
                    long number = t.number();
                    if (number == 0 || number > MAX_TRACK_NUMBER || declared.containsKey(number))
                        throw fail();
                    declared.put(number, t);
                });
        s.tracks = declared;
    }

    /**
     * One TrackEntry: validates children, reads the track's properties. Returns {isVideo, number,
     * codec}.
     */
    private static WebmTrack webmTrackEntry(byte[] b, WebmElement entry, WebmState s) {
        long[] type = {0};
        long[] number = {0};
        String[] codec = {""};
        WebmElement[] video = {null};
        webmKnownChildren(
                b,
                entry,
                TRACK_ENTRY_CHILDREN,
                s,
                c -> {
                    if (c.id == TRACK_TYPE) type[0] = uint(b, c);
                    else if (c.id == TRACK_NUMBER) number[0] = uint(b, c);
                    else if (c.id == CODEC_ID) codec[0] = webmString(b, c);
                    else if (c.id == VIDEO_ID) video[0] = c;
                    else if (c.id == CONTENT_ENCODINGS) throw fail();
                    else if (c.id == AUDIO) webmKnownChildren(b, c, AUDIO_CHILDREN, s, x -> {});
                });
        boolean isVideo = type[0] == 1 || video[0] != null;
        if (!(isVideo ? VIDEO_CODECS : AUDIO_CODECS).contains(codec[0])) throw fail();
        if (isVideo) {
            s.videoTracks++;
            WebmElement v = video[0];
            if (v == null) throw fail();
            webmVideoSize(b, v, s);
        }
        return new WebmTrack(isVideo, number[0], codec[0]);
    }

    private static void webmVideoSize(byte[] b, WebmElement video, WebmState s) {
        long[] w = {0};
        long[] h = {0};
        webmKnownChildren(
                b,
                video,
                VIDEO_CHILDREN,
                s,
                field -> {
                    if (field.id == PIXEL_WIDTH) w[0] = uint(b, field);
                    else if (field.id == PIXEL_HEIGHT) h[0] = uint(b, field);
                });
        if (w[0] == 0 || h[0] == 0) throw fail();
        s.sizes.add(w[0], h[0]);
    }

    /**
     * A block's track number: an EBML variable-size integer, marker bit removed. Returns {number,
     * bytes}.
     */
    private static long[] webmTrackNumber(byte[] b, long at, long end) {
        if (at >= end) throw fail();
        int lead = b[(int) at] & 0xFF;
        if (lead == 0) throw fail();
        int length = 1;
        while ((lead & (0x80 >>> (length - 1))) == 0) length++;
        if (at + length > end) throw fail();
        long value = lead & (0xFF >>> length);
        for (int i = 1; i < length; i++) value = (value << 8) | (b[(int) at + i] & 0xFF);
        return new long[] {value, length};
    }

    /**
     * A SimpleBlock or a BlockGroup's Block: track number, 2-byte timecode, flags, then the frame.
     * The track must be declared; a video frame is never laced, and the size it declares is
     * checked.
     */
    private static void webmBlock(byte[] b, WebmElement block, WebmState s) {
        Map<Long, WebmTrack> tracks = s.tracks;
        if (tracks == null) throw fail();
        long[] number = webmTrackNumber(b, block.data, block.end);
        long flags = block.data + number[1] + 2;
        if (flags >= block.end) throw fail();
        WebmTrack track = tracks.get(number[0]);
        if (track == null) throw fail();
        if (!track.video()) return;
        if (((b[(int) flags] >> 1) & 3) != 0) throw fail();
        byte[] frame = Arrays.copyOfRange(b, (int) flags + 1, (int) block.end);
        if (VP8.equals(track.codec())) {
            VideoStreams.FrameSize size = VideoStreams.vp8FrameSize(frame);
            if (size != null) s.sizes.add(size.width(), size.height());
        } else {
            for (VideoStreams.FrameSize size : VideoStreams.vp9FrameSizes(frame)) {
                s.sizes.add(size.width(), size.height());
            }
        }
    }

    /**
     * Info: Title and DateUTC zeroed, muxer names kept but short, everything a player does not need
     * voided.
     */
    private static void webmInfo(byte[] b, WebmElement info, WebmState s) {
        webmKnownChildren(
                b,
                info,
                INFO_CHILDREN,
                s,
                c -> {
                    if (c.id == TITLE || c.id == DATE_UTC) s.zero.add(c);
                    else if ((c.id == MUXING_APP || c.id == WRITING_APP)
                            && (c.end - c.data) > MAX_MUXER_NAME) throw fail();
                });
    }

    private static void webmClusterChild(byte[] b, WebmElement c, WebmState s) {
        if (c.id == VOID_ID) {
            s.zero.add(c);
        } else if (c.id == SIMPLE_BLOCK) {
            webmBlock(b, c, s);
        } else if (c.id == ENCRYPTED_BLOCK) {
            throw fail();
        } else if (c.id == BLOCK_GROUP) {
            webmKnownChildren(
                    b,
                    c,
                    BLOCK_GROUP_CHILDREN,
                    s,
                    g -> {
                        if (g.id == BLOCK) webmBlock(b, g, s);
                    });
        }
    }

    private static void webmSegmentChild(byte[] b, WebmElement e, WebmState s) {
        if (e.id == TAGS || e.id == ATTACHMENTS || e.id == CHAPTERS || e.id == CUES) {
            s.voided.add(e);
        } else if (e.id == VOID_ID) {
            s.zero.add(e);
        } else if (e.id == TRACKS) {
            webmTracks(b, e, s);
        } else if (e.id == SEEK_HEAD) {
            webmSeekHead(b, e, s.zero);
        } else if (e.id == INFO) {
            webmInfo(b, e, s);
        } else if (e.id == CLUSTER) {
            children(b, e, c -> webmClusterChild(b, c, s));
        }
    }

    private static byte[] voidElement(int length) {
        byte[] output = new byte[length];
        output[0] = (byte) VOID_ID;
        int width = Math.min(8, length - 1);
        long n = (long) length - 1 - width;
        for (int i = width; i >= 1; i--) {
            output[i] = (byte) (n & 0xFF);
            n >>= 8;
        }
        output[1] |= (byte) (0x80 >>> (width - 1));
        return output;
    }

    /** WebM parser. */
    static Parsed webm(byte[] b) {
        WebmElement h = readElement(b, 0, b.length);
        if (h == null || h.id != EBML_HEADER || h.end == 0 || h.end > b.length) throw fail();
        WebmState state = new WebmState();
        webmHeader(b, h, state.zero);

        WebmElement segment = readElement(b, h.end, b.length);
        if (segment == null || segment.id != SEGMENT) throw fail();

        boolean known = segment.hasEnd();
        if (known && segment.end > b.length) throw fail();
        long limit = known ? segment.end : (long) b.length;

        long pos = segment.data;
        long cut = limit;
        boolean stopped = false;

        while (pos < limit && !stopped) {
            WebmElement element = readElement(b, pos, limit);
            if (element == null || !SEGMENT_CHILDREN.contains(element.id)) {
                if (known) throw fail();
                cut = pos;
                break;
            }

            if (!element.hasEnd()) {
                // Only a Cluster may have unknown size
                if (element.id != CLUSTER) throw fail();
                long q = element.data;
                while (q < limit) {
                    WebmElement child = readElement(b, q, limit);
                    if (child == null) {
                        pos = q;
                        if (known) throw fail();
                        cut = pos;
                        stopped = true;
                        break;
                    }
                    if (!CLUSTER_CHILDREN.contains(child.id)) break;
                    if (!child.hasEnd() || child.end > limit) throw fail();
                    webmClusterChild(b, child, state);
                    q = child.end;
                }
                if (!stopped) pos = q;
                continue;
            }

            if (element.end > limit) throw fail();

            webmSegmentChild(b, element, state);

            pos = element.end;
        }

        if (pos >= limit) cut = limit;

        if (state.videoTracks == 0) throw new NoVideoException();

        byte[] output = Arrays.copyOfRange(b, 0, (int) cut);

        // Zero out elements in place
        for (WebmElement e : state.zero) {
            if (e.hasEnd()) {
                Arrays.fill(output, (int) e.data, (int) e.end, (byte) 0);
            }
        }

        // Void out segments (Tags, Attachments, Chapters) with proper EBML void encoding
        for (WebmElement e : state.voided) {
            if (e.hasEnd()) {
                int len = (int) (e.end - e.start);
                byte[] ve = voidElement(len);
                System.arraycopy(ve, 0, output, (int) e.start, len);
            }
        }

        return new Parsed(output, state.sizes, 1);
    }
}
