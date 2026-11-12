package dev.earful;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * The WebM parser of the structural sanitizer, as docs/contract.md ("Sanitizing") describes it (MP4
 * is {@link Mp4Parser}). It returns the sanitized bytes, every declared size and the frame count
 * (1), or throws {@link MalformedFileException} or {@link NoVideoException}.
 */
final class VideoParsers {
    private VideoParsers() {}

    private static MalformedFileException fail() {
        throw new MalformedFileException();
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
