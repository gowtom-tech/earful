package dev.earful;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;

/**
 * MP4 (ISO base media), as docs/contract.md ("Sanitizing") describes it: cut after the last
 * top-level box; turn location, metadata and side boxes, unknown boxes in the movie and fragment
 * structure, and any mdat no chunk offset points into, into free boxes of the same size with zeroed
 * content, and zero existing free/skip boxes, so every chunk offset stays valid. Video is H.264 or
 * HEVC ({@link Mp4Video}); where the samples lie, and the bytes no sample covers, is {@link
 * Mp4Samples}. The same reading as @earful-dev/core's sanitize.ts.
 */
final class Mp4Parser {
    private Mp4Parser() {}

    private static final Set<String> TOP =
            Set.of(
                    "ftyp", "moov", "mdat", "free", "skip", "wide", "moof", "mfra", "styp", "sidx",
                    "ssix", "prft", "pdin", "emsg", "uuid", "meta", "udta");

    private static final Set<String> NEUTRALISE =
            Set.of("udta", "meta", "uuid", "XMP_", "©xyz", "wide", "emsg", "pdin", "sidx", "prft");

    private static final Set<String> CONTAINERS =
            Set.of(
                    "moov", "trak", "mdia", "minf", "dinf", "stbl", "edts", "mvex", "moof", "traf",
                    "mfra");

    /** Containers whose children must be known boxes: anything else becomes a zeroed free box. */
    private static final Set<String> STRICT_CONTAINERS =
            Set.of("moov", "trak", "mdia", "minf", "stbl", "mvex", "moof", "traf");

    /** The boxes the movie and fragment structure may hold (ISO 14496-12); the rest are zeroed. */
    private static final Set<String> KNOWN_CHILDREN =
            Stream.of(
                            CONTAINERS.stream(),
                            NEUTRALISE.stream(),
                            Stream.of(
                                    "free skip mvhd tkhd tref elst mdhd hdlr vmhd smhd nmhd sthd"
                                            .split(" ")),
                            Stream.of(
                                    "hmhd dref stsd stts ctts cslg stss stps sdtp sbgp sgpd stsz"
                                            .split(" ")),
                            Stream.of(
                                    "stz2 stsc stco co64 subs saiz saio mehd trex leva mfhd tfhd"
                                            .split(" ")),
                            Stream.of("tfdt", "trun", "senc", "iods"))
                    .flatMap(s -> s)
                    .collect(Collectors.toUnmodifiableSet());

    /** ftyp and styp hold a major brand, a minor version and compatible brands: 14 at most. */
    private static final int MAX_BRANDS_PAYLOAD = 64;

    /** Containers nested deeper than this below the top level are refused. */
    private static final int MAX_DEPTH = 16;

    /** Handlers and sample entries of timed metadata or text: GPMF, camm, mebx, subtitles. */
    private static final Set<String> METADATA_HANDLERS =
            Set.of("meta", "camm", "text", "sbtl", "subt");

    private static final Set<String> METADATA_ENTRIES =
            Set.of(
                    "gpmd", "camm", "mebx", "mett", "metx", "urim", "tx3g", "wvtt", "stpp", "c608",
                    "c708");

    /** Sample entries that are pictures: their width and height are checked on every track. */
    private static final Set<String> VISUAL_ENTRIES =
            Set.of(
                    "avc1", "avc2", "avc3", "avc4", "hvc1", "hev1", "dvh1", "dvhe", "dva1", "dvav",
                    "vvc1", "vvi1", "evc1", "av01", "vp08", "vp09", "mp4v", "s263", "h263", "encv",
                    "jpeg", "mjpa", "mjpb", "mjp2", "png ", "apch", "apcn", "apcs", "apco", "ap4h",
                    "ap4x", "raw ", "2vuy", "yuv2", "cvid", "SVQ3", "dvc ", "dvcp", "vc-1", "avs3");

    private static final byte[] FREE = "free".getBytes(StandardCharsets.ISO_8859_1);

    /** A 64-bit value past 2^53 becomes this, which fits nowhere (as in the TypeScript). */
    private static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;

    /**
     * A box: its type, where it starts, its header length (8 or 16) and its end (exclusive).
     *
     * @param type the four-character type
     * @param start where the box starts
     * @param header the header length
     * @param end where the box ends
     */
    record Box(String type, int start, int header, int end) {
        int payload() {
            return start + header;
        }
    }

    /**
     * A sample entry of stsd, with the width and height of a VisualSampleEntry (0 when too short).
     *
     * @param box the entry
     * @param width at offset 24 of the payload
     * @param height at offset 26 of the payload
     */
    record Entry(Box box, int width, int height) {
        String type() {
            return box.type();
        }
    }

    /**
     * Sample sizes from stsz (field 32, constant or listed) or stz2 (packed 4, 8 or 16-bit fields).
     *
     * @param count the number of samples
     * @param constant the size of every sample, 0 when listed
     * @param at where the listed sizes start
     * @param field the bits per listed size
     */
    record SampleSizes(long count, long constant, int at, int field) {}

    /**
     * stsc: entry count and where its 12-byte entries start.
     *
     * @param count the number of entries
     * @param at where the entries start
     */
    record Stsc(int count, int at) {}

    /**
     * How a video track's samples are read: NAL units behind big-endian lengths.
     *
     * @param hevc whether the stream is HEVC (else H.264)
     * @param lengthSize the bytes of each NAL unit's length
     */
    record VideoStream(boolean hevc, int lengthSize) {}

    /** A growable list of longs, so a million chunk offsets are not a million boxed objects. */
    static final class LongList {
        private long[] items = new long[8];
        private int size;

        void add(long value) {
            if (size == items.length) items = Arrays.copyOf(items, size * 2);
            items[size++] = value;
        }

        long get(int i) {
            return items[i];
        }

        int size() {
            return size;
        }

        long[] sorted() {
            long[] copy = Arrays.copyOf(items, size);
            Arrays.sort(copy);
            return copy;
        }
    }

    /** A track, from its trak box. */
    static final class Track {
        /** track_ID from tkhd, which fragments refer to. */
        long id;

        /** From the hdlr directly under mdia (QuickTime puts a second one under minf). */
        String handler = "";

        long tkhdWidth;
        long tkhdHeight;
        final List<Entry> entries = new ArrayList<>();
        @Nullable SampleSizes sampleSizes;
        @Nullable Stsc stsc;

        /** This track's chunk offsets, from stco or co64. */
        final LongList chunks = new LongList();

        /** Set for a video track once its sample entries are checked. */
        @Nullable VideoStream video;

        boolean metadata;
    }

    /** What the walk over the boxes collects. */
    static final class State {
        final List<Track> tracks = new ArrayList<>();

        /** Every chunk offset from stco and co64. */
        final LongList offsets = new LongList();

        /** trex default_sample_size by track_ID, for fragments whose tfhd gives none. */
        final Map<Long, Long> trexSizes = new HashMap<>();

        /** Samples and chunks the tables and fragments declare, against maxVideoSamples. */
        long samples;

        long chunks;
        final long maxSamples;

        State(long maxSamples) {
            this.maxSamples = maxSamples;
        }
    }

    static MalformedFileException fail() {
        throw Binary.malformed();
    }

    /** Sanitizes an MP4 or QuickTime file. */
    static Parsed parse(byte[] b, boolean allowMetadataTracks, long maxVideoSamples) {
        List<Box> boxes = new ArrayList<>();
        int end = topLevel(b, boxes);
        byte[] out = Arrays.copyOf(b, end);
        State state = new State(maxVideoSamples);
        for (Box box : boxes) {
            if (NEUTRALISE.contains(box.type())) {
                neutralise(out, box, true);
            } else if (isFree(box)) {
                neutralise(out, box, false);
            } else if (CONTAINERS.contains(box.type())) {
                walk(out, box.payload(), box.end(), 1, state, null, box.type());
            }
        }
        List<Mp4Samples.Run> regions = keptMdats(out, state.offsets.sorted(), boxes);
        Sizes sizes = new Sizes();
        tracks(out, state.tracks, sizes);
        return Mp4Samples.scan(out, boxes, state, regions, sizes, allowMetadataTracks);
    }

    /** The top-level boxes; returns where the file ends (the rest is cut off). */
    private static int topLevel(byte[] b, List<Box> boxes) {
        int pos = 0;
        while (pos + 8 <= b.length) {
            // Something that is not a known top-level box is where the file ends.
            if (!TOP.contains(Binary.fourCc(b, pos + 4))) break;
            Box box = readBox(b, pos, b.length);
            if (box == null) throw fail();
            // ftyp and styp hold brands, and nothing else can ride in them.
            boolean brands = "ftyp".equals(box.type()) || "styp".equals(box.type());
            if (brands && box.end() - box.payload() > MAX_BRANDS_PAYLOAD) throw fail();
            boxes.add(box);
            pos = box.end();
        }
        if (boxes.isEmpty() || !"ftyp".equals(boxes.get(0).type())) throw fail();
        if (boxes.stream().noneMatch(x -> "moov".equals(x.type()))) throw fail();
        return pos;
    }

    /** A box at {@code pos} that fits before {@code limit}, or null. */
    static @Nullable Box readBox(byte[] b, long pos, long limit) {
        if (pos + 8 > limit) return null;
        int p = (int) pos;
        String type = Binary.fourCc(b, p + 4);
        long size = Binary.u32be(b, p);
        int header = 8;
        if (size == 1) {
            if (pos + 16 > limit) return null;
            size = u64be(b, p + 8);
            header = 16;
        } else if (size == 0) {
            size = limit - pos;
        }
        if (size < header || pos + size > limit) return null;
        return new Box(type, p, header, (int) (pos + size));
    }

    /** A 64-bit big-endian number; anything past 2^53 becomes 2^53 - 1, which fits nowhere. */
    static long u64be(byte[] b, int at) {
        long high = Binary.u32be(b, at);
        return high > 0x1FFFFFL ? MAX_SAFE_INTEGER : (high << 32) + Binary.u32be(b, at + 4);
    }

    /** Visits each child box of {@code [start, end)}; a child that does not fit is malformed. */
    static void children(byte[] b, int start, int end, Consumer<Box> visit) {
        int pos = start;
        while (pos < end) {
            Box box = readBox(b, pos, end);
            if (box == null) throw fail();
            visit.accept(box);
            pos = box.end();
        }
    }

    private static boolean isFree(Box box) {
        return "free".equals(box.type()) || "skip".equals(box.type());
    }

    private static void neutralise(byte[] out, Box box, boolean rename) {
        if (rename) System.arraycopy(FREE, 0, out, box.start() + 4, 4);
        Arrays.fill(out, box.payload(), box.end(), (byte) 0);
    }

    /** Side boxes, free space and boxes unknown to a strict container: zeroed. True if one. */
    private static boolean neutralised(byte[] out, Box box, String parent) {
        boolean unknown =
                STRICT_CONTAINERS.contains(parent) && !KNOWN_CHILDREN.contains(box.type());
        boolean free = isFree(box);
        if (!free && !unknown && !NEUTRALISE.contains(box.type())) return false;
        neutralise(out, box, !free);
        return true;
    }

    /** A full box's entry count, checked to fit entries of {@code width}: [first, count]. */
    private static int[] fullBoxEntries(byte[] out, Box box, int width) {
        int p = box.payload();
        if (p + 8 > box.end()) throw fail();
        long count = Binary.u32be(out, p + 4);
        if (count * width > (long) box.end() - p - 8) throw fail();
        return new int[] {p + 8, (int) count};
    }

    private static void walk(
            byte[] out,
            int start,
            int end,
            int level,
            State state,
            @Nullable Track track,
            String parent) {
        if (level > MAX_DEPTH) throw fail();
        children(out, start, end, box -> walkChild(out, box, level, state, track, parent));
    }

    private static void walkChild(
            byte[] out, Box box, int level, State state, @Nullable Track track, String parent) {
        if (neutralised(out, box, parent)) return;
        String type = box.type();
        if ("trak".equals(type)) {
            Track t = new Track();
            state.tracks.add(t);
            walk(out, box.payload(), box.end(), level + 1, state, t, type);
        } else if (CONTAINERS.contains(type)) {
            walk(out, box.payload(), box.end(), level + 1, state, track, type);
        } else if ("stco".equals(type) || "co64".equals(type)) {
            chunkOffsets(out, box, state, track);
        } else if ("trex".equals(type)) {
            trex(out, box, state);
        } else if (track != null) {
            trackBox(out, box, state, track, parent);
        }
    }

    /** tkhd, hdlr, stsd and the sample tables of one track. */
    private static void trackBox(byte[] out, Box box, State state, Track track, String parent) {
        String type = box.type();
        if ("tkhd".equals(type)) {
            tkhd(out, box, track);
        } else if ("hdlr".equals(type) && "mdia".equals(parent)) {
            if (box.payload() + 12 > box.end()) throw fail();
            track.handler = Binary.fourCc(out, box.payload() + 8);
        } else if ("stsd".equals(type)) {
            stsd(out, box, track);
        } else if ("stsz".equals(type) || "stz2".equals(type)) {
            sampleSizes(out, box, state, track);
        } else if ("stsc".equals(type)) {
            int[] entries = fullBoxEntries(out, box, 12);
            track.stsc = new Stsc(entries[1], entries[0]);
        }
    }

    /** tkhd: track_ID, and the width and height in 16.16 fixed point at the end. */
    private static void tkhd(byte[] out, Box box, Track track) {
        int p = box.payload();
        if (p + 1 > box.end()) throw fail();
        boolean v1 = out[p] == 1;
        int at = v1 ? p + 88 : p + 76;
        if (at + 8 > box.end()) throw fail();
        track.id = Binary.u32be(out, v1 ? p + 20 : p + 12);
        track.tkhdWidth = Binary.u32be(out, at) >>> 16;
        track.tkhdHeight = Binary.u32be(out, at + 4) >>> 16;
    }

    private static void stsd(byte[] out, Box box, Track track) {
        int[] entries = fullBoxEntries(out, box, 8);
        int q = entries[0];
        for (int i = 0; i < entries[1]; i++) {
            Box entry = readBox(out, q, box.end());
            if (entry == null) throw fail();
            // VisualSampleEntry: width and height at offset 24 of the payload.
            boolean visual = entry.end() - entry.start() >= entry.header() + 28;
            int at = entry.payload();
            track.entries.add(
                    new Entry(
                            entry,
                            visual ? Binary.u16be(out, at + 24) : 0,
                            visual ? Binary.u16be(out, at + 26) : 0));
            q = entry.end();
        }
    }

    /** stsz (a constant size, or one 32-bit size per sample) or stz2 (packed sizes). */
    private static void sampleSizes(byte[] out, Box box, State state, Track track) {
        int p = box.payload();
        if (p + 12 > box.end()) throw fail();
        long count = Binary.u32be(out, p + 8);
        long room = (long) box.end() - p - 12;
        if ("stsz".equals(box.type())) {
            long constant = Binary.u32be(out, p + 4);
            if (constant == 0 && count * 4 > room) throw fail();
            track.sampleSizes = new SampleSizes(count, constant, p + 12, 32);
        } else {
            int field = out[p + 7] & 0xFF;
            boolean known = field == 4 || field == 8 || field == 16;
            if (!known || (count * field + 7) / 8 > room) throw fail();
            track.sampleSizes = new SampleSizes(count, 0, p + 12, field);
        }
        countSamples(state, count);
    }

    /** Adds samples the tables or fragments declare, refusing more than maxVideoSamples. */
    static void countSamples(State state, long count) {
        state.samples += count;
        if (state.samples > state.maxSamples) throw fail();
    }

    private static void chunkOffsets(byte[] out, Box box, State state, @Nullable Track track) {
        boolean wide = "co64".equals(box.type());
        int[] entries = fullBoxEntries(out, box, wide ? 8 : 4);
        state.chunks += entries[1];
        if (state.chunks > state.maxSamples) throw fail();
        for (int i = 0; i < entries[1]; i++) {
            long offset =
                    wide ? u64be(out, entries[0] + i * 8) : Binary.u32be(out, entries[0] + i * 4);
            state.offsets.add(offset);
            if (track != null) track.chunks.add(offset);
        }
    }

    /** trex: a track's defaults for fragments; only default_sample_size locates samples. */
    private static void trex(byte[] out, Box box, State state) {
        int p = box.payload();
        if (p + 24 > box.end()) throw fail();
        state.trexSizes.put(Binary.u32be(out, p + 4), Binary.u32be(out, p + 16));
    }

    /** An mdat is kept when a chunk offset points into it, or when it follows a moof. */
    private static List<Mp4Samples.Run> keptMdats(byte[] out, long[] offsets, List<Box> boxes) {
        List<Mp4Samples.Run> regions = new ArrayList<>();
        for (int i = 0; i < boxes.size(); i++) {
            Box box = boxes.get(i);
            if (!"mdat".equals(box.type())) continue;
            boolean afterMoof = i > 0 && "moof".equals(boxes.get(i - 1).type());
            if (afterMoof || pointsInto(offsets, box)) {
                regions.add(new Mp4Samples.Run(box.payload(), box.end()));
            } else {
                neutralise(out, box, true);
            }
        }
        return regions;
    }

    /** Whether a sorted chunk offset lies in the data of {@code box}. */
    private static boolean pointsInto(long[] offsets, Box box) {
        long data = box.payload();
        int lo = 0;
        int hi = offsets.length;
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (offsets[mid] < data) lo = mid + 1;
            else hi = mid;
        }
        return lo < offsets.length && offsets[lo] < box.end();
    }

    /** Sizes from tkhd and every picture entry; a video track must state both, and be checked. */
    private static void tracks(byte[] out, List<Track> tracks, Sizes sizes) {
        int videoTracks = 0;
        for (Track t : tracks) {
            t.metadata =
                    METADATA_HANDLERS.contains(t.handler)
                            || t.entries.stream()
                                    .anyMatch(e -> METADATA_ENTRIES.contains(e.type()));
            declaredSizes(t, sizes);
            if ("vide".equals(t.handler)) videoTracks++;
            t.video = trackVideo(out, t, sizes);
        }
        if (videoTracks == 0) throw new NoVideoException();
    }

    private static void declaredSizes(Track t, Sizes sizes) {
        if (t.tkhdWidth > 0 && t.tkhdHeight > 0) sizes.add(t.tkhdWidth, t.tkhdHeight);
        // Every picture sample entry is checked, whatever the track's handler says.
        for (Entry e : t.entries) {
            if (VISUAL_ENTRIES.contains(e.type()) && e.width() > 0 && e.height() > 0) {
                sizes.add(e.width(), e.height());
            }
        }
    }

    /** A video track must say how big it is, in tkhd and its entries, and be H.264 or HEVC. */
    private static VideoStream videoTrack(byte[] out, Track t, Sizes sizes) {
        if (t.tkhdWidth == 0 || t.tkhdHeight == 0 || t.entries.isEmpty()) throw fail();
        for (Entry e : t.entries) {
            if (e.width() == 0 || e.height() == 0) throw fail();
            if (!VISUAL_ENTRIES.contains(e.type())) sizes.add(e.width(), e.height());
        }
        return Mp4Video.stream(out, t.entries, sizes);
    }

    /**
     * A vide track's stream; for any other track, the stream its picture sample entries describe,
     * if any: a decoder takes the codec from the entry, whatever the handler (ffmpeg makes any
     * non-audio track with an avc1 entry a video stream), so those are checked the same.
     */
    private static @Nullable VideoStream trackVideo(byte[] out, Track t, Sizes sizes) {
        if ("vide".equals(t.handler)) return videoTrack(out, t, sizes);
        java.util.List<Entry> pictures = new java.util.ArrayList<>();
        for (Entry e : t.entries) {
            if (VISUAL_ENTRIES.contains(e.type())) pictures.add(e);
        }
        return pictures.isEmpty() ? null : Mp4Video.stream(out, pictures, sizes);
    }
}
