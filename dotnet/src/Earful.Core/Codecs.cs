namespace Earful;

/// <summary>A stream that cannot be read: refused as a damaged file.</summary>
internal sealed class MalformedStreamException : Exception
{
    public MalformedStreamException()
        : base("malformed video stream")
    {
    }
}

/// <summary>
/// The picture size a video stream itself declares, which is what a decoder allocates, for the
/// decompression-bomb check: a container can say 64 x 48 while its frames say 16384 x 16384.
/// VP8 (RFC 6386 9.1), VP9 (bitstream spec 6.2 and Annex B), H.264 (ITU-T H.264 7.3.2.1.1) and
/// HEVC (ITU-T H.265 7.3.2.2.1 and 7.3.3). The same rules as packages/core/src/codecs.ts; sizes
/// are longs, so a crafted Exp-Golomb code never wraps round to a small or negative size.
/// </summary>
internal static class Codecs
{
    private static void Malformed() => throw new MalformedStreamException();

    /// <summary>Reads bits most significant first, and refuses to read past the end.</summary>
    private ref struct BitReader(ReadOnlySpan<byte> data)
    {
        private readonly ReadOnlySpan<byte> _data = data;
        private long _at;

        public int Bit()
        {
            if (_at >= (long)_data.Length * 8)
                Malformed();
            var value = (_data[(int)(_at >> 3)] >> (int)(7 - (_at & 7))) & 1;
            _at++;
            return value;
        }

        /// <summary><paramref name="count"/> bits (at most 32) as an unsigned number.</summary>
        public long Bits(int count)
        {
            long value = 0;
            for (var i = 0; i < count; i++)
                value = value * 2 + Bit();
            return value;
        }

        public void Skip(int count)
        {
            if (_at + count > (long)_data.Length * 8)
                Malformed();
            _at += count;
        }

        /// <summary>An unsigned Exp-Golomb code; more than 31 leading zeros is malformed.</summary>
        public long Ue()
        {
            var zeros = 0;
            while (Bit() == 0)
            {
                if (++zeros > 31)
                    Malformed();
            }
            return (1L << zeros) - 1 + Bits(zeros);
        }

        /// <summary>A signed Exp-Golomb code.</summary>
        public long Se()
        {
            var code = Ue();
            return code % 2 == 1 ? (code + 1) / 2 : -(code / 2);
        }
    }

    // --- VP8 ----------------------------------------------------------------------------------------

    /// <summary>A VP8 keyframe's size; null for an inter frame, which cannot change it.</summary>
    internal static (long Width, long Height)? Vp8FrameSize(ReadOnlySpan<byte> frame)
    {
        if (frame.Length < 3)
            Malformed();
        if ((frame[0] & 1) == 1)
            return null;
        if (frame.Length < 10 || frame[3] != 0x9D || frame[4] != 0x01 || frame[5] != 0x2A)
            Malformed();
        return ((frame[6] | (frame[7] << 8)) & 0x3FFF, (frame[8] | (frame[9] << 8)) & 0x3FFF);
    }

    // --- VP9 ----------------------------------------------------------------------------------------

    /// <summary>
    /// The sizes a VP9 frame declares, or every frame of a superframe: keyframes, intra-only frames
    /// and inter frames that give an explicit size. An inter frame that takes its size from a
    /// reference, or one that shows an existing frame, declares none.
    /// </summary>
    internal static List<(long Width, long Height)> Vp9FrameSizes(ReadOnlySpan<byte> frame)
    {
        if (frame.Length == 0)
            Malformed();
        var sizes = new List<(long, long)>();
        var frames = Vp9Superframe(frame);
        if (frames is null)
        {
            AddVp9FrameSize(frame, sizes);
            return sizes;
        }
        foreach (var (start, length) in frames)
            AddVp9FrameSize(frame.Slice(start, length), sizes);
        return sizes;
    }

    private static void AddVp9FrameSize(ReadOnlySpan<byte> frame, List<(long, long)> sizes)
    {
        if (Vp9FrameSize(frame) is { } size)
            sizes.Add(size);
    }

    /// <summary>The frames of a superframe (Annex B) as (start, length), or null when <paramref name="data"/> is a single frame.</summary>
    private static List<(int Start, int Length)>? Vp9Superframe(ReadOnlySpan<byte> data)
    {
        var marker = data[^1];
        if ((marker & 0xE0) != 0xC0)
            return null;
        var count = (marker & 7) + 1;
        var width = ((marker >> 3) & 3) + 1;
        var indexLength = 2 + count * width;
        if (indexLength > data.Length || data[data.Length - indexLength] != marker)
            return null;
        var frames = new List<(int, int)>(count);
        long at = 0;
        var p = data.Length - indexLength + 1;
        for (var i = 0; i < count; i++)
        {
            long size = 0;
            for (var k = 0; k < width; k++)
                size += (long)data[p++] << (8 * k);
            if (size == 0)
                Malformed();
            // Bounded here so every frame is a valid slice; the sum is checked below, as in TypeScript.
            frames.Add(((int)Math.Min(at, data.Length), (int)Math.Min(size, Math.Max(0, data.Length - at))));
            at += size;
        }
        if (at + indexLength != data.Length)
            Malformed();
        return frames;
    }

    private const long Vp9Sync = 0x498342;

    /// <summary>One VP9 frame's uncompressed header, as far as its size.</summary>
    private static (long, long)? Vp9FrameSize(ReadOnlySpan<byte> frame)
    {
        var r = new BitReader(frame);
        if (r.Bits(2) != 2)
            Malformed();
        var low = r.Bit();
        var profile = low + 2 * r.Bit();
        if (profile == 3 && r.Bit() != 0)
            Malformed();
        if (r.Bit() == 1)
            return null; // show_existing_frame
        var keyframe = r.Bit() == 0;
        var showFrame = r.Bit();
        var errorResilient = r.Bit();
        if (keyframe)
        {
            if (r.Bits(24) != Vp9Sync)
                Malformed();
            Vp9ColorConfig(ref r, profile);
            return Vp9Size(ref r);
        }
        return Vp9NonKeyFrameSize(ref r, profile, showFrame, errorResilient);
    }

    /// <summary>A non-key frame: an intra-only frame states its size; an inter frame states one only when no reference gives it.</summary>
    private static (long, long)? Vp9NonKeyFrameSize(ref BitReader r, int profile, int showFrame, int errorResilient)
    {
        var intraOnly = showFrame == 0 ? r.Bit() : 0;
        if (errorResilient == 0)
            r.Skip(2); // reset_frame_context
        if (intraOnly == 1)
        {
            if (r.Bits(24) != Vp9Sync)
                Malformed();
            if (profile > 0)
                Vp9ColorConfig(ref r, profile);
            r.Skip(8); // refresh_frame_flags
            return Vp9Size(ref r);
        }
        r.Skip(8 + 3 * 4); // refresh_frame_flags; ref_frame_idx and sign_bias for each of 3 references
        for (var i = 0; i < 3; i++)
        {
            if (r.Bit() == 1)
                return null; // found_ref: the size of a reference
        }
        return Vp9Size(ref r);
    }

    private static (long, long) Vp9Size(ref BitReader r)
    {
        var width = r.Bits(16) + 1;
        return (width, r.Bits(16) + 1);
    }

    private static void Vp9ColorConfig(ref BitReader r, int profile)
    {
        if (profile >= 2)
            r.Skip(1); // ten_or_twelve_bit
        var sRgb = r.Bits(3) == 7;
        var subsampled = profile == 1 || profile == 3;
        if (!sRgb)
            r.Skip(subsampled ? 4 : 1); // color_range, then subsampling_x, subsampling_y, reserved
        else if (subsampled)
            r.Skip(1); // reserved_zero
    }

    // --- H.264 and HEVC -----------------------------------------------------------------------------

    /// <summary>The RBSP of a NAL unit after its <paramref name="header"/> bytes: emulation-prevention bytes (00 00 03) removed.</summary>
    private static byte[] Rbsp(ReadOnlySpan<byte> nal, int header)
    {
        var output = new byte[Math.Max(0, nal.Length - header)];
        var n = 0;
        var zeros = 0;
        for (var i = header; i < nal.Length; i++)
        {
            var value = nal[i];
            if (zeros >= 2 && value == 3)
            {
                zeros = 0;
                continue;
            }
            zeros = value == 0 ? zeros + 1 : 0;
            output[n++] = value;
        }
        return output[..n];
    }

    /// <summary>Profiles whose SPS carries chroma format, bit depths and scaling matrices.</summary>
    private static readonly HashSet<long> H264HighProfiles = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

    /// <summary>An H.264 SPS NAL unit's coded size, in whole macroblocks (what a decoder allocates).</summary>
    internal static (long Width, long Height) H264SpsSize(ReadOnlySpan<byte> nal)
    {
        if (nal.Length < 1 || (nal[0] & 0x1F) != 7)
            Malformed();
        var r = new BitReader(Rbsp(nal, 1));
        var profile = r.Bits(8);
        r.Skip(16); // constraint flags, reserved, level_idc
        r.Ue(); // seq_parameter_set_id
        if (H264HighProfiles.Contains(profile))
            H264ChromaAndScaling(ref r);
        r.Ue(); // log2_max_frame_num_minus4
        H264PicOrderCount(ref r);
        r.Ue(); // max_num_ref_frames
        r.Skip(1); // gaps_in_frame_num_value_allowed_flag
        var widthInMbs = r.Ue() + 1;
        var heightInMapUnits = r.Ue() + 1;
        var frameMbsOnly = r.Bit();
        return (widthInMbs * 16, (2 - frameMbsOnly) * heightInMapUnits * 16);
    }

    private static void H264ChromaAndScaling(ref BitReader r)
    {
        var chroma = r.Ue();
        if (chroma == 3)
            r.Skip(1); // separate_colour_plane_flag
        r.Ue(); // bit_depth_luma_minus8
        r.Ue(); // bit_depth_chroma_minus8
        r.Skip(1); // qpprime_y_zero_transform_bypass_flag
        if (r.Bit() == 0)
            return; // seq_scaling_matrix_present_flag
        var lists = chroma == 3 ? 12 : 8;
        for (var i = 0; i < lists; i++)
        {
            if (r.Bit() == 1)
                H264ScalingList(ref r, i < 6 ? 16 : 64);
        }
    }

    /// <summary>Skips a scaling list (7.3.2.1.1.1): deltas until the list ends or a delta makes the next scale 0.</summary>
    private static void H264ScalingList(ref BitReader r, int size)
    {
        long last = 8;
        long next = 8;
        for (var j = 0; j < size && next != 0; j++)
        {
            // Exact, as in TypeScript: a delta of up to 2^31 never wraps (the modulus is non-negative).
            next = (((last + r.Se() + 256) % 256) + 256) % 256;
            last = next == 0 ? last : next;
        }
    }

    private static void H264PicOrderCount(ref BitReader r)
    {
        var type = r.Ue();
        if (type == 0)
        {
            r.Ue(); // log2_max_pic_order_cnt_lsb_minus4
        }
        else if (type == 1)
        {
            r.Skip(1); // delta_pic_order_always_zero_flag
            r.Se(); // offset_for_non_ref_pic
            r.Se(); // offset_for_top_to_bottom_field
            var cycle = r.Ue();
            if (cycle > 255)
                Malformed();
            for (var i = 0; i < cycle; i++)
                r.Se();
        }
        else if (type != 2)
        {
            Malformed();
        }
    }

    /// <summary>An HEVC SPS NAL unit's pic_width_in_luma_samples and pic_height_in_luma_samples.</summary>
    internal static (long Width, long Height) HevcSpsSize(ReadOnlySpan<byte> nal)
    {
        if (nal.Length < 2 || ((nal[0] >> 1) & 0x3F) != 33)
            Malformed();
        var r = new BitReader(Rbsp(nal, 2));
        r.Skip(4); // sps_video_parameter_set_id
        var subLayers = (int)r.Bits(3); // sps_max_sub_layers_minus1
        r.Skip(1); // sps_temporal_id_nesting_flag
        HevcProfileTierLevel(ref r, subLayers);
        r.Ue(); // sps_seq_parameter_set_id
        if (r.Ue() == 3)
            r.Skip(1); // chroma_format_idc; separate_colour_plane_flag
        var width = r.Ue();
        return (width, r.Ue());
    }

    /// <summary>Skips profile_tier_level(1, maxSubLayersMinus1) (7.3.3).</summary>
    private static void HevcProfileTierLevel(ref BitReader r, int subLayers)
    {
        r.Skip(88 + 8); // the general profile (88 bits) and general_level_idc
        Span<bool> profilePresent = stackalloc bool[subLayers];
        Span<bool> levelPresent = stackalloc bool[subLayers];
        for (var i = 0; i < subLayers; i++)
        {
            profilePresent[i] = r.Bit() == 1;
            levelPresent[i] = r.Bit() == 1;
        }
        if (subLayers > 0)
            r.Skip(2 * (8 - subLayers)); // reserved_zero_2bits
        for (var i = 0; i < subLayers; i++)
        {
            if (profilePresent[i])
                r.Skip(88);
            if (levelPresent[i])
                r.Skip(8);
        }
    }
}
