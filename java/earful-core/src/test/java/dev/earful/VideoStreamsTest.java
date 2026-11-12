package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.VideoStreams.FrameSize;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/**
 * Ported from packages/core/test/codecs.test.ts, on the same real streams (ffmpeg 7.1.1: libvpx,
 * libvpx-vp9, libx264, libx265 on testsrc2). Expected sizes are the coded sizes a decoder allocates
 * (for H.264, whole macroblocks).
 */
class VideoStreamsTest {
    private static byte[] fixture(String name) {
        try {
            return Files.readAllBytes(
                    Contract.dir().resolve("../packages/core/test/fixtures/codecs").resolve(name));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    /** The frames of an IVF file: a 32-byte file header, then a 12-byte header per frame. */
    private static List<byte[]> ivfFrames(String name) {
        byte[] b = fixture(name);
        List<byte[]> frames = new ArrayList<>();
        for (int p = 32; p + 12 <= b.length; ) {
            int size = (int) Binary.u32le(b, p);
            frames.add(Arrays.copyOfRange(b, p + 12, p + 12 + size));
            p += 12 + size;
        }
        return frames;
    }

    /** The NAL units of an Annex B stream, start codes removed. */
    private static List<byte[]> nalUnits(String name) {
        byte[] b = fixture(name);
        List<Integer> starts = new ArrayList<>();
        for (int i = 0; i + 3 <= b.length; i++) {
            if (b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1) {
                starts.add(i + 3);
            }
        }
        List<byte[]> units = new ArrayList<>();
        for (int k = 0; k < starts.size(); k++) {
            int s = starts.get(k);
            int end = k + 1 < starts.size() ? starts.get(k + 1) - 3 : b.length;
            while (end > s && b[end - 1] == 0) {
                end--; // a four-byte start code's leading zero
            }
            units.add(Arrays.copyOfRange(b, s, end));
        }
        return units;
    }

    private static byte[] nal(String name, int type, boolean hevc) {
        return nalUnits(name).stream()
                .filter(n -> (hevc ? (n[0] >> 1) & 0x3f : n[0] & 0x1f) == type)
                .findFirst()
                .orElseThrow();
    }

    /** Writes bits most significant first, as VP9's uncompressed header is read. */
    private static byte[] bits(long... valuesAndWidths) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int acc = 0;
        int n = 0;
        for (int f = 0; f < valuesAndWidths.length; f += 2) {
            long value = valuesAndWidths[f];
            for (int i = (int) valuesAndWidths[f + 1] - 1; i >= 0; i--) {
                acc = (acc << 1) | (int) ((value >>> i) & 1);
                if (++n == 8) {
                    out.write(acc);
                    acc = 0;
                    n = 0;
                }
            }
        }
        if (n > 0) {
            out.write(acc << (8 - n));
        }
        // Room for the rest of a header and a compressed body the size check never reads.
        out.writeBytes(new byte[16]);
        return out.toByteArray();
    }

    /** A VP9 superframe: the frames, then the index (marker, little-endian sizes, marker). */
    private static byte[] superframe(byte[]... frames) {
        int marker = 0xc0 | (3 << 3) | (frames.length - 1); // 4 bytes per size
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] f : frames) {
            out.writeBytes(f);
        }
        out.write(marker);
        for (byte[] f : frames) {
            out.writeBytes(
                    new byte[] {
                        (byte) f.length,
                        (byte) (f.length >> 8),
                        (byte) (f.length >> 16),
                        (byte) (f.length >>> 24)
                    });
        }
        out.write(marker);
        return out.toByteArray();
    }

    // ---- VP8 ----

    @ParameterizedTest
    @CsvSource({"vp8-64x48.ivf, 64, 48", "vp8-1920x1080.ivf, 1920, 1080"})
    void vp8_reads_a_keyframes_size(String name, long width, long height) {
        assertThat(VideoStreams.vp8FrameSize(ivfFrames(name).get(0)))
                .isEqualTo(new FrameSize(width, height));
    }

    @Test
    void vp8_answers_null_for_an_inter_frame_which_cannot_change_the_size() {
        assertThat(VideoStreams.vp8FrameSize(ivfFrames("vp8-64x48.ivf").get(1))).isNull();
    }

    @Test
    void vp8_reads_the_14_bit_size_and_ignores_the_2_scaling_bits() {
        byte[] key = ivfFrames("vp8-64x48.ivf").get(0).clone();
        Arrays.fill(key, 6, 10, (byte) 0xff); // width and height 16383, scale 3
        assertThat(VideoStreams.vp8FrameSize(key)).isEqualTo(new FrameSize(16383, 16383));
    }

    @Test
    void vp8_refuses_a_keyframe_without_the_start_code_or_too_short_to_hold_its_size() {
        byte[] key = ivfFrames("vp8-64x48.ivf").get(0).clone();
        key[3] = 0;
        assertThatThrownBy(() -> VideoStreams.vp8FrameSize(key))
                .isInstanceOf(MalformedFileException.class);
        byte[] shortKey = Arrays.copyOf(ivfFrames("vp8-64x48.ivf").get(0), 8);
        assertThatThrownBy(() -> VideoStreams.vp8FrameSize(shortKey))
                .isInstanceOf(MalformedFileException.class);
        assertThatThrownBy(() -> VideoStreams.vp8FrameSize(new byte[2]))
                .isInstanceOf(MalformedFileException.class);
    }

    // ---- VP9 ----

    @ParameterizedTest
    @CsvSource({
        "vp9-p0-64x48.ivf, 64, 48",
        "vp9-p1-64x48.ivf, 64, 48",
        "vp9-p2-100x60.ivf, 100, 60"
    })
    void vp9_reads_a_keyframes_size_in_every_profiles_colour_config(
            String name, long width, long height) {
        assertThat(VideoStreams.vp9FrameSizes(ivfFrames(name).get(0)))
                .containsExactly(new FrameSize(width, height));
    }

    @Test
    void vp9_answers_no_size_for_an_inter_frame_that_takes_its_size_from_a_reference() {
        for (String name : List.of("vp9-p0-64x48.ivf", "vp9-p1-64x48.ivf", "vp9-p2-100x60.ivf")) {
            assertThat(VideoStreams.vp9FrameSizes(ivfFrames(name).get(1))).as(name).isEmpty();
        }
    }

    @Test
    void vp9_reads_every_frame_of_a_superframe() {
        byte[] key = ivfFrames("vp9-p0-64x48.ivf").get(0);
        byte[] inter = ivfFrames("vp9-p0-64x48.ivf").get(1);
        assertThat(VideoStreams.vp9FrameSizes(superframe(key, inter)))
                .containsExactly(new FrameSize(64, 48));
        assertThat(VideoStreams.vp9FrameSizes(superframe(key, key)))
                .containsExactly(new FrameSize(64, 48), new FrameSize(64, 48));
    }

    @Test
    void vp9_refuses_a_superframe_index_whose_sizes_do_not_add_up() {
        byte[] bad =
                superframe(
                        ivfFrames("vp9-p0-64x48.ivf").get(0), ivfFrames("vp9-p0-64x48.ivf").get(1));
        bad[bad.length - 2] = 0x7f; // the last size's top byte
        assertThatThrownBy(() -> VideoStreams.vp9FrameSizes(bad))
                .isInstanceOf(MalformedFileException.class);
    }

    @Test
    void vp9_reads_an_intra_only_frames_size() {
        byte[] intraOnly =
                bits(
                        0b10, 2, // frame_marker
                        0, 1, // profile_low_bit
                        0, 1, // profile_high_bit
                        0, 1, // show_existing_frame
                        1, 1, // frame_type: non-key
                        0, 1, // show_frame
                        0, 1, // error_resilient_mode
                        1, 1, // intra_only
                        0, 2, // reset_frame_context
                        0x498342, 24, // frame_sync_code
                        0xff, 8, // refresh_frame_flags
                        16383, 16, // frame_width_minus_1
                        16383, 16); // frame_height_minus_1
        assertThat(VideoStreams.vp9FrameSizes(intraOnly))
                .containsExactly(new FrameSize(16384, 16384));
    }

    @Test
    void vp9_reads_the_explicit_size_of_an_inter_frame_that_changes_resolution() {
        byte[] resized =
                bits(
                        0b10, 2, 0, 1, 0, 1, //
                        0, 1, // show_existing_frame
                        1, 1, // non-key
                        1, 1, // show_frame (so no intra_only bit)
                        0, 1, // error_resilient_mode
                        0, 2, // reset_frame_context
                        0x01, 8, // refresh_frame_flags
                        0, 3, 0, 1, // LAST: ref_frame_idx, sign_bias
                        1, 3, 0, 1, // GOLDEN
                        2, 3, 0, 1, // ALTREF
                        0, 1, 0, 1, 0, 1, // found_ref, three times: none
                        9999, 16, // frame_width_minus_1
                        4999, 16); // frame_height_minus_1
        assertThat(VideoStreams.vp9FrameSizes(resized)).containsExactly(new FrameSize(10000, 5000));
    }

    @Test
    void vp9_answers_no_size_for_a_frame_that_shows_an_existing_one() {
        assertThat(VideoStreams.vp9FrameSizes(bits(0b10, 2, 0, 1, 0, 1, 1, 1, 3, 3))).isEmpty();
    }

    @Test
    void vp9_reads_profile_3_which_has_a_reserved_bit_after_the_profile() {
        byte[] key =
                bits(
                        0b10, 2, //
                        1, 1, // profile_low_bit
                        1, 1, // profile_high_bit: profile 3
                        0, 1, // reserved_zero
                        0, 1, // show_existing_frame
                        0, 1, // frame_type: key
                        1, 1, // show_frame
                        0, 1, // error_resilient_mode
                        0x498342, 24, //
                        0, 1, // ten_or_twelve_bit
                        7, 3, // color_space: sRGB
                        0, 1, // reserved_zero (profile 1 or 3 with sRGB)
                        639, 16, //
                        479, 16);
        assertThat(VideoStreams.vp9FrameSizes(key)).containsExactly(new FrameSize(640, 480));
    }

    @Test
    void vp9_refuses_a_wrong_frame_marker_or_a_keyframe_without_the_sync_code() {
        byte[] key = ivfFrames("vp9-p0-64x48.ivf").get(0);
        byte[] marker = key.clone();
        marker[0] = 0;
        assertThatThrownBy(() -> VideoStreams.vp9FrameSizes(marker))
                .isInstanceOf(MalformedFileException.class);
        byte[] unsynced = key.clone();
        unsynced[1] ^= 0x10;
        assertThatThrownBy(() -> VideoStreams.vp9FrameSizes(unsynced))
                .isInstanceOf(MalformedFileException.class);
        assertThatThrownBy(() -> VideoStreams.vp9FrameSizes(new byte[0]))
                .isInstanceOf(MalformedFileException.class);
    }

    // ---- H.264 ----

    @ParameterizedTest
    @CsvSource({
        "h264-baseline-64x48.264, 64, 48",
        "h264-high-30x18.264, 32, 32",
        "h264-cqm-1280x720.264, 1280, 720",
        "h264-444-64x48.264, 64, 48",
        "h264-high10-64x48.264, 64, 48"
    })
    void h264_reads_the_coded_size_in_whole_macroblocks(String name, long width, long height) {
        assertThat(VideoStreams.h264SpsSize(nal(name, 7, false)))
                .isEqualTo(new FrameSize(width, height));
    }

    @Test
    void h264_refuses_an_sps_that_ends_before_its_size_or_a_nal_unit_that_is_not_an_sps() {
        byte[] cut = Arrays.copyOf(nal("h264-cqm-1280x720.264", 7, false), 6);
        assertThatThrownBy(() -> VideoStreams.h264SpsSize(cut))
                .isInstanceOf(MalformedFileException.class);
        byte[] pps = nal("h264-baseline-64x48.264", 8, false);
        assertThatThrownBy(() -> VideoStreams.h264SpsSize(pps))
                .isInstanceOf(MalformedFileException.class);
    }

    // ---- HEVC ----

    @ParameterizedTest
    @CsvSource({
        "hevc-main-64x48.hevc, 64, 48",
        "hevc-main-1920x1080.hevc, 1920, 1080",
        "hevc-main10-100x60.hevc, 104, 64",
        "hevc-444-64x48.hevc, 64, 48"
    })
    void hevc_reads_the_luma_size(String name, long width, long height) {
        assertThat(VideoStreams.hevcSpsSize(nal(name, 33, true)))
                .isEqualTo(new FrameSize(width, height));
    }

    @Test
    void hevc_refuses_an_sps_that_ends_before_its_size_or_a_nal_unit_that_is_not_an_sps() {
        byte[] cut = Arrays.copyOf(nal("hevc-main-64x48.hevc", 33, true), 8);
        assertThatThrownBy(() -> VideoStreams.hevcSpsSize(cut))
                .isInstanceOf(MalformedFileException.class);
        byte[] vps = nal("hevc-main-64x48.hevc", 32, true);
        assertThatThrownBy(() -> VideoStreams.hevcSpsSize(vps))
                .isInstanceOf(MalformedFileException.class);
    }

    /**
     * The largest width an SPS can state (pic_width_in_mbs_minus1 = 2^32 - 2, the longest code
     * allowed) is read exactly, never wrapped to a small or negative number that would pass the
     * size check (.NET's port had that overflow).
     */
    @Test
    void reads_the_largest_width_an_sps_can_state_without_overflow() {
        byte[] rbsp =
                bits(
                        66,
                        8, // profile_idc: baseline
                        0,
                        16, // constraint flags, reserved, level_idc
                        1,
                        1, // seq_parameter_set_id 0
                        1,
                        1, // log2_max_frame_num_minus4 0
                        0b011,
                        3, // pic_order_cnt_type 2
                        1,
                        1, // max_num_ref_frames 0
                        0,
                        1, // gaps_in_frame_num_value_allowed_flag
                        0,
                        31, // pic_width_in_mbs_minus1 = 2^32 - 2: 31 zeros, then 2^32 - 1
                        0xFFFFFFFFL,
                        32,
                        1,
                        1, // pic_height_in_map_units_minus1 0
                        1,
                        1); // frame_mbs_only_flag
        // As an encoder writes it: 0x03 after two zero bytes before any byte up to 0x03.
        ByteArrayOutputStream nal = new ByteArrayOutputStream();
        nal.write(0x67);
        int zeros = 0;
        for (byte value : rbsp) {
            if (zeros >= 2 && (value & 0xFF) <= 3) {
                nal.write(3);
                zeros = 0;
            }
            nal.write(value);
            zeros = value == 0 ? zeros + 1 : 0;
        }
        assertThat(VideoStreams.h264SpsSize(nal.toByteArray()))
                .isEqualTo(new FrameSize(0xFFFFFFFFL * 16, 16));
        Sizes sizes = new Sizes();
        sizes.add(0xFFFFFFFFL * 16, 0xFFFFFFFFL * 16);
        assertThat(sizes.maxArea()).isEqualTo(Long.MAX_VALUE); // saturates, never wraps
    }

    @Test
    void refuses_an_exp_golomb_code_of_more_than_31_leading_zeros() {
        // An SPS NAL header, profile 66, flags and level, then 40 zero bits: no code ends.
        byte[] sps = new byte[] {0x67, 66, 0, 30, 0, 0, 0, 0, 0, 1};
        assertThatThrownBy(() -> VideoStreams.h264SpsSize(sps))
                .isInstanceOf(MalformedFileException.class);
    }
}
