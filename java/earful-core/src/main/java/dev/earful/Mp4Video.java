package dev.earful;

import dev.earful.Mp4Parser.Box;
import dev.earful.Mp4Parser.Entry;
import dev.earful.Mp4Parser.VideoStream;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * MP4 video: the sample entry's configuration (avcC, hvcC) and every sample's NAL units. Every SPS,
 * in the configuration or in a sample, is read for the size a decoder allocates ({@link
 * VideoStreams}).
 */
final class Mp4Video {
    private Mp4Video() {}

    private static final Set<String> AVC_ENTRIES = Set.of("avc1", "avc3");
    private static final Set<String> HEVC_ENTRIES = Set.of("hvc1", "hev1");

    /** A VisualSampleEntry's fixed fields (ISO 14496-12 12.1.3), before its child boxes. */
    private static final int VISUAL_ENTRY_FIELDS = 78;

    /** A video track's stream: every entry checked, and all of them read the same way. */
    static VideoStream stream(byte[] out, List<Entry> entries, Sizes sizes) {
        VideoStream stream = null;
        for (Entry entry : entries) {
            VideoStream s = entry(out, entry, sizes);
            if (stream != null && !stream.equals(s)) throw Mp4Parser.fail();
            stream = s;
        }
        if (stream == null) throw Mp4Parser.fail();
        return stream;
    }

    /**
     * A video sample entry must be avc1 or avc3 with an avcC, or hvc1 or hev1 with an hvcC; avc1
     * and hvc1 keep their parameter sets there, so need one SPS at least.
     */
    private static VideoStream entry(byte[] out, Entry entry, Sizes sizes) {
        boolean hevc = HEVC_ENTRIES.contains(entry.type());
        if (!hevc && !AVC_ENTRIES.contains(entry.type())) throw Mp4Parser.fail();
        Box config = config(out, entry.box(), hevc ? "hvcC" : "avcC");
        int[] read = hevc ? hevcConfig(out, config, sizes) : avcConfig(out, config, sizes);
        boolean outOfBand = "avc1".equals(entry.type()) || "hvc1".equals(entry.type());
        if (read[1] == 0 && outOfBand) throw Mp4Parser.fail();
        return new VideoStream(hevc, read[0]);
    }

    /** The last child box of {@code type} after the entry's fields. */
    private static Box config(byte[] out, Box entry, String type) {
        Box config = null;
        int pos = entry.payload() + VISUAL_ENTRY_FIELDS;
        while (pos < entry.end()) {
            Box child = Mp4Parser.readBox(out, pos, entry.end());
            if (child == null) throw Mp4Parser.fail();
            if (type.equals(child.type())) config = child;
            pos = child.end();
        }
        if (config == null) throw Mp4Parser.fail();
        return config;
    }

    /** avcC (ISO 14496-15 5.3.3.1): NAL length size, then each SPS: [length size, SPS count]. */
    private static int[] avcConfig(byte[] out, Box box, Sizes sizes) {
        int p = box.payload();
        if (p + 6 > box.end()) throw Mp4Parser.fail();
        int count = out[p + 5] & 0x1F;
        int q = p + 6;
        for (int i = 0; i < count; i++) q = configUnit(out, q, box.end(), false, sizes);
        return new int[] {(out[p + 4] & 3) + 1, count};
    }

    /** hvcC (ISO 14496-15 8.3.3.1): NAL length size, then arrays of parameter sets by type. */
    private static int[] hevcConfig(byte[] out, Box box, Sizes sizes) {
        int p = box.payload();
        if (p + 23 > box.end()) throw Mp4Parser.fail();
        int q = p + 23;
        int spsCount = 0;
        int arrays = out[p + 22] & 0xFF;
        for (int a = 0; a < arrays; a++) {
            if (q + 3 > box.end()) throw Mp4Parser.fail();
            boolean sps = (out[q] & 0x3F) == 33;
            int count = Binary.u16be(out, q + 1);
            q += 3;
            for (int i = 0; i < count; i++)
                q = configUnit(out, q, box.end(), true, sps ? sizes : null);
            if (sps) spsCount += count;
        }
        return new int[] {(out[p + 21] & 3) + 1, spsCount};
    }

    /** One parameter set behind a 16-bit length at {@code at}: returns where the next starts. */
    private static int configUnit(
            byte[] out, int at, int end, boolean hevc, @Nullable Sizes sizes) {
        if (at + 2 > end) throw Mp4Parser.fail();
        int length = Binary.u16be(out, at);
        if (at + 2 + length > end) throw Mp4Parser.fail();
        if (sizes != null) readSps(out, at + 2, at + 2 + length, hevc, sizes);
        return at + 2 + length;
    }

    /** Reads one SPS for its size; a stream that cannot be read is a damaged file. */
    private static void readSps(byte[] out, long start, long end, boolean hevc, Sizes sizes) {
        byte[] nal = Arrays.copyOfRange(out, (int) start, (int) end);
        VideoStreams.FrameSize size =
                hevc ? VideoStreams.hevcSpsSize(nal) : VideoStreams.h264SpsSize(nal);
        sizes.add(size.width(), size.height());
    }

    private static boolean isSps(int header, boolean hevc) {
        return hevc ? ((header >>> 1) & 0x3F) == 33 : (header & 0x1F) == 7;
    }

    /**
     * A video sample is a run of NAL units behind their lengths: none may overrun it, and every SPS
     * is read.
     */
    static void sample(byte[] out, long start, long end, VideoStream stream, Sizes sizes) {
        long q = start;
        while (q < end) {
            if (q + stream.lengthSize() > end) throw Mp4Parser.fail();
            long length = 0;
            for (int i = 0; i < stream.lengthSize(); i++) {
                length = length * 256 + (out[(int) q + i] & 0xFF);
            }
            q += stream.lengthSize();
            if (length > end - q) throw Mp4Parser.fail();
            if (length > 0 && isSps(out[(int) q] & 0xFF, stream.hevc())) {
                readSps(out, q, q + length, stream.hevc(), sizes);
            }
            q += length;
        }
    }
}
