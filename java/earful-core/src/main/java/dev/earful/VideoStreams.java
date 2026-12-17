package dev.earful;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * The picture size a video stream itself declares, which is what a decoder allocates, for the
 * decompression-bomb check: a container can say 64 x 48 while its frames say 16384 x 16384. VP8
 * (RFC 6386 9.1), VP9 (bitstream spec 6.2 and Annex B), H.264 (ITU-T H.264 7.3.2.1.1) and HEVC
 * (ITU-T H.265 7.3.2.2.1 and 7.3.3). The same reading as @earful-dev/core's codecs.ts; anything it
 * cannot read is {@link MalformedFileException}.
 */
final class VideoStreams {
    private static final long VP9_SYNC = 0x498342L;

    /** Profiles whose SPS carries chroma format, bit depths and scaling matrices. */
    private static final Set<Long> H264_HIGH_PROFILES =
            Set.of(100L, 110L, 122L, 244L, 44L, 83L, 86L, 118L, 128L, 138L, 139L, 134L, 135L);

    private VideoStreams() {}

    /**
     * A picture's width and height in pixels.
     *
     * @param width in pixels
     * @param height in pixels
     */
    record FrameSize(long width, long height) {}

    /** Reads bits most significant first, and refuses to read past the end. */
    private static final class BitReader {
        private final byte[] data;
        private final long length;
        private long at;

        @SuppressWarnings("PMD.ArrayIsStoredDirectly") // because: it only reads, within one call
        BitReader(byte[] data) {
            this.data = data;
            this.length = data.length * 8L;
        }

        int bit() {
            if (at >= length) {
                throw Binary.malformed();
            }
            int value = (data[(int) (at >>> 3)] >>> (7 - (int) (at & 7))) & 1;
            at++;
            return value;
        }

        /** {@code count} bits (at most 32) as an unsigned number. */
        long bits(int count) {
            long value = 0;
            for (int i = 0; i < count; i++) {
                value = value * 2 + bit();
            }
            return value;
        }

        void skip(long count) {
            if (at + count > length) {
                throw Binary.malformed();
            }
            at += count;
        }

        /** An unsigned Exp-Golomb code; more than 31 leading zeros is malformed. */
        long ue() {
            int zeros = 0;
            while (bit() == 0) {
                if (++zeros > 31) {
                    throw Binary.malformed();
                }
            }
            return (1L << zeros) - 1 + bits(zeros);
        }

        /** A signed Exp-Golomb code. */
        long se() {
            long code = ue();
            return code % 2 == 1 ? (code + 1) / 2 : -(code / 2);
        }
    }

    // ---- VP8 ------------------------------------------------------------------------------

    /** A VP8 keyframe's size; null for an inter frame, which cannot change it. */
    static @Nullable FrameSize vp8FrameSize(byte[] frame) {
        if (frame.length < 3) {
            throw Binary.malformed();
        }
        if ((frame[0] & 1) == 1) {
            return null;
        }
        if (frame.length < 10
                || (frame[3] & 0xFF) != 0x9d
                || frame[4] != 0x01
                || (frame[5] & 0xFF) != 0x2a) {
            throw Binary.malformed();
        }
        return new FrameSize(Binary.u16le(frame, 6) & 0x3fff, Binary.u16le(frame, 8) & 0x3fff);
    }

    // ---- VP9 ------------------------------------------------------------------------------

    /**
     * The sizes a VP9 frame declares, or every frame of a superframe: keyframes, intra-only frames
     * and inter frames that give an explicit size. An inter frame that takes its size from a
     * reference, or one that shows an existing frame, declares none.
     */
    static List<FrameSize> vp9FrameSizes(byte[] frame) {
        if (frame.length == 0) {
            throw Binary.malformed();
        }
        List<FrameSize> sizes = new ArrayList<>();
        for (byte[] f : vp9Superframe(frame)) {
            FrameSize size = vp9FrameSize(f);
            if (size != null) {
                sizes.add(size);
            }
        }
        return sizes;
    }

    /** The frames of a superframe (Annex B), or just {@code data} when it is a single frame. */
    private static List<byte[]> vp9Superframe(byte[] data) {
        int marker = data[data.length - 1] & 0xFF;
        if ((marker & 0xe0) != 0xc0) {
            return List.of(data);
        }
        int count = (marker & 7) + 1;
        int width = ((marker >>> 3) & 3) + 1;
        int indexLength = 2 + count * width;
        if (indexLength > data.length || (data[data.length - indexLength] & 0xFF) != marker) {
            return List.of(data);
        }
        List<byte[]> frames = new ArrayList<>(count);
        long at = 0;
        int p = data.length - indexLength + 1;
        for (int i = 0; i < count; i++) {
            long size = 0;
            for (int k = 0; k < width; k++) {
                size += (long) (data[p++] & 0xFF) << (8 * k);
            }
            if (size == 0 || at + size > data.length) {
                throw Binary.malformed();
            }
            frames.add(Arrays.copyOfRange(data, (int) at, (int) (at + size)));
            at += size;
        }
        if (at + indexLength != data.length) {
            throw Binary.malformed();
        }
        return frames;
    }

    /** One VP9 frame's uncompressed header, as far as its size. */
    private static @Nullable FrameSize vp9FrameSize(byte[] frame) {
        BitReader r = new BitReader(frame);
        if (r.bits(2) != 2) {
            throw Binary.malformed();
        }
        int low = r.bit();
        int profile = low + 2 * r.bit();
        if (profile == 3 && r.bit() != 0) {
            throw Binary.malformed();
        }
        if (r.bit() == 1) {
            return null; // show_existing_frame
        }
        boolean keyframe = r.bit() == 0;
        int showFrame = r.bit();
        int errorResilient = r.bit();
        if (keyframe) {
            if (r.bits(24) != VP9_SYNC) {
                throw Binary.malformed();
            }
            vp9ColorConfig(r, profile);
            return vp9Size(r);
        }
        return vp9NonKeyFrameSize(r, profile, showFrame, errorResilient);
    }

    /**
     * A non-key frame: an intra-only frame states its size; an inter frame states one only when no
     * reference gives it.
     */
    private static @Nullable FrameSize vp9NonKeyFrameSize(
            BitReader r, int profile, int showFrame, int errorResilient) {
        int intraOnly = showFrame == 0 ? r.bit() : 0;
        if (errorResilient == 0) {
            r.skip(2); // reset_frame_context
        }
        if (intraOnly == 1) {
            if (r.bits(24) != VP9_SYNC) {
                throw Binary.malformed();
            }
            if (profile > 0) {
                vp9ColorConfig(r, profile);
            }
            r.skip(8); // refresh_frame_flags
            return vp9Size(r);
        }
        r.skip(8 + 3 * 4); // refresh_frame_flags; ref_frame_idx and sign_bias for 3 references
        for (int i = 0; i < 3; i++) {
            if (r.bit() == 1) {
                return null; // found_ref: the size of a reference
            }
        }
        return vp9Size(r);
    }

    private static FrameSize vp9Size(BitReader r) {
        long width = r.bits(16) + 1;
        return new FrameSize(width, r.bits(16) + 1);
    }

    private static void vp9ColorConfig(BitReader r, int profile) {
        if (profile >= 2) {
            r.skip(1); // ten_or_twelve_bit
        }
        boolean srgb = r.bits(3) == 7;
        boolean subsampled = profile == 1 || profile == 3;
        if (!srgb) {
            r.skip(subsampled ? 4 : 1); // color_range, then subsampling_x, subsampling_y, reserved
        } else if (subsampled) {
            r.skip(1); // reserved_zero
        }
    }

    // ---- H.264 and HEVC -------------------------------------------------------------------

    /**
     * The RBSP of a NAL unit after its {@code header} bytes: emulation-prevention bytes removed.
     */
    private static byte[] rbsp(byte[] nal, int header) {
        byte[] out = new byte[nal.length];
        int n = 0;
        int zeros = 0;
        for (int i = header; i < nal.length; i++) {
            byte value = nal[i];
            if (zeros >= 2 && value == 3) {
                zeros = 0;
                continue;
            }
            zeros = value == 0 ? zeros + 1 : 0;
            out[n++] = value;
        }
        return Arrays.copyOf(out, n);
    }

    /** An H.264 SPS NAL unit's coded size, in whole macroblocks (what a decoder allocates). */
    static FrameSize h264SpsSize(byte[] nal) {
        if (nal.length < 1 || (nal[0] & 0x1f) != 7) {
            throw Binary.malformed();
        }
        BitReader r = new BitReader(rbsp(nal, 1));
        long profile = r.bits(8);
        r.skip(16); // constraint flags, reserved, level_idc
        r.ue(); // seq_parameter_set_id
        if (H264_HIGH_PROFILES.contains(profile)) {
            h264ChromaAndScaling(r);
        }
        r.ue(); // log2_max_frame_num_minus4
        h264PicOrderCount(r);
        r.ue(); // max_num_ref_frames
        r.skip(1); // gaps_in_frame_num_value_allowed_flag
        long widthInMbs = r.ue() + 1;
        long heightInMapUnits = r.ue() + 1;
        int frameMbsOnly = r.bit();
        return new FrameSize(widthInMbs * 16, (2 - frameMbsOnly) * heightInMapUnits * 16);
    }

    private static void h264ChromaAndScaling(BitReader r) {
        long chroma = r.ue();
        if (chroma == 3) {
            r.skip(1); // separate_colour_plane_flag
        }
        r.ue(); // bit_depth_luma_minus8
        r.ue(); // bit_depth_chroma_minus8
        r.skip(1); // qpprime_y_zero_transform_bypass_flag
        if (r.bit() == 0) {
            return; // seq_scaling_matrix_present_flag
        }
        int lists = chroma == 3 ? 12 : 8;
        for (int i = 0; i < lists; i++) {
            if (r.bit() == 1) {
                h264ScalingList(r, i < 6 ? 16 : 64);
            }
        }
    }

    /**
     * Skips a scaling list (7.3.2.1.1.1): deltas until the list ends or a delta makes the next
     * scale 0. The remainder keeps its sign, as JavaScript's does.
     */
    private static void h264ScalingList(BitReader r, int size) {
        long last = 8;
        long next = 8;
        for (int j = 0; j < size && next != 0; j++) {
            next = (last + r.se() + 256) % 256;
            last = next == 0 ? last : next;
        }
    }

    private static void h264PicOrderCount(BitReader r) {
        long type = r.ue();
        if (type == 0) {
            r.ue(); // log2_max_pic_order_cnt_lsb_minus4
        } else if (type == 1) {
            r.skip(1); // delta_pic_order_always_zero_flag
            r.se(); // offset_for_non_ref_pic
            r.se(); // offset_for_top_to_bottom_field
            long cycle = r.ue();
            if (cycle > 255) {
                throw Binary.malformed();
            }
            for (int i = 0; i < cycle; i++) {
                r.se();
            }
        } else if (type != 2) {
            throw Binary.malformed();
        }
    }

    /** An HEVC SPS NAL unit's pic_width_in_luma_samples and pic_height_in_luma_samples. */
    static FrameSize hevcSpsSize(byte[] nal) {
        if (nal.length < 2 || ((nal[0] >>> 1) & 0x3f) != 33) {
            throw Binary.malformed();
        }
        BitReader r = new BitReader(rbsp(nal, 2));
        r.skip(4); // sps_video_parameter_set_id
        int subLayers = (int) r.bits(3); // sps_max_sub_layers_minus1
        r.skip(1); // sps_temporal_id_nesting_flag
        hevcProfileTierLevel(r, subLayers);
        r.ue(); // sps_seq_parameter_set_id
        if (r.ue() == 3) {
            r.skip(1); // chroma_format_idc 3: separate_colour_plane_flag
        }
        long width = r.ue();
        return new FrameSize(width, r.ue());
    }

    /** Skips profile_tier_level(1, maxSubLayersMinus1) (7.3.3). */
    private static void hevcProfileTierLevel(BitReader r, int subLayers) {
        r.skip(88 + 8); // the general profile (88 bits) and general_level_idc
        boolean[] profilePresent = new boolean[subLayers];
        boolean[] levelPresent = new boolean[subLayers];
        for (int i = 0; i < subLayers; i++) {
            profilePresent[i] = r.bit() == 1;
            levelPresent[i] = r.bit() == 1;
        }
        if (subLayers > 0) {
            r.skip(2L * (8 - subLayers)); // reserved_zero_2bits
        }
        for (int i = 0; i < subLayers; i++) {
            if (profilePresent[i]) {
                r.skip(88);
            }
            if (levelPresent[i]) {
                r.skip(8);
            }
        }
    }
}
