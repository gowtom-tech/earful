using Earful;

namespace Earful.Tests;

/// <summary>
/// Codec size extractors: VP8, VP9, H.264 SPS and HEVC SPS.
/// Tests mirror packages/core/test/codecs.test.ts so the same fixtures validate both languages.
/// </summary>
public class CodecsTests
{
    /// <summary>The TypeScript tests' fixtures: one copy, shared.</summary>
    private static byte[] Fixture(string name) => File.ReadAllBytes(Path.Combine(FixtureDir(), name));

    private static string FixtureDir()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "packages", "core", "test", "fixtures", "codecs")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(dir.FullName, "packages", "core", "test", "fixtures", "codecs");
    }

    /// <summary>The frames of an IVF file: a 32-byte file header, then a 12-byte header before each frame.</summary>
    private static byte[][] IvfFrames(string name)
    {
        var b = Fixture(name);
        var frames = new List<byte[]>();
        for (var p = 32; p + 12 <= b.Length;)
        {
            var size = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
            frames.Add(b.Skip(p + 12).Take(size).ToArray());
            p += 12 + size;
        }

        return [.. frames];
    }

    /// <summary>The NAL units of an Annex B stream, start codes removed.</summary>
    private static byte[][] NalUnits(string name)
    {
        var b = Fixture(name);
        var starts = new List<int>();
        for (var i = 0; i + 3 <= b.Length; i++)
            if (b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1)
                starts.Add(i + 3);
        return starts.Select((s, k) =>
        {
            var end = k + 1 < starts.Count ? starts[k + 1] - 3 : b.Length;
            while (end > s && b[end - 1] == 0)
                end--; // a four-byte start code's leading zero
            return b.Skip(s).Take(end - s).ToArray();
        }).ToArray();
    }

    private static byte[] H264Sps(string name) => NalUnits(name).First(n => (n[0] & 0x1f) == 7);

    private static byte[] HevcSps(string name) => NalUnits(name).First(n => (((n[0] >> 1) & 0x3f)) == 33);

    /// <summary>Writes bits most significant first, as VP9's uncompressed header is read.</summary>
    private static byte[] Bits(params (int Value, int Width)[] fields)
    {
        var out_ = new List<byte>();
        var acc = 0;
        var n = 0;
        foreach (var (value, width) in fields)
        {
            for (var i = width - 1; i >= 0; i--)
            {
                acc = (acc << 1) | ((value >> i) & 1);
                if (++n == 8)
                {
                    out_.Add((byte)acc);
                    acc = 0;
                    n = 0;
                }
            }
        }

        if (n > 0)
            out_.Add((byte)(acc << (8 - n)));
        // Room for the rest of a header and a compressed body the size check never reads.
        out_.AddRange(Enumerable.Repeat<byte>(0, 16));
        return [.. out_];
    }

    /// <summary>A VP9 superframe: the frames, then the index (marker, little-endian sizes, marker).</summary>
    private static byte[] Superframe(params byte[][] frames)
    {
        var marker = 0xc0 | (3 << 3) | (frames.Length - 1); // 4 bytes per size
        var sizes = new List<byte>();
        foreach (var f in frames)
        {
            sizes.Add((byte)(f.Length & 0xff));
            sizes.Add((byte)((f.Length >> 8) & 0xff));
            sizes.Add((byte)((f.Length >> 16) & 0xff));
            sizes.Add((byte)(f.Length >> 24));
        }

        var all = new List<byte>();
        foreach (var f in frames)
            all.AddRange(f);
        all.Add((byte)marker);
        all.AddRange(sizes);
        all.Add((byte)marker);
        return [.. all];
    }

    // --- VP8 ---------------------------------------------------------------------------------------

    [Theory]
    [InlineData("vp8-64x48.ivf", 64, 48)]
    [InlineData("vp8-1920x1080.ivf", 1920, 1080)]
    public void Vp8FrameSize_Reads_Keyframe_Size(string name, int width, int height)
    {
        var frames = IvfFrames(name);
        var result = Codecs.Vp8FrameSize(frames[0]);
        Assert.NotNull(result);
        Assert.Equal(width, result.Value.Width);
        Assert.Equal(height, result.Value.Height);
    }

    [Fact]
    public void Vp8FrameSize_Answers_Null_For_Inter_Frame()
    {
        var frames = IvfFrames("vp8-64x48.ivf");
        var result = Codecs.Vp8FrameSize(frames[1]);
        Assert.Null(result);
    }

    [Fact]
    public void Vp8FrameSize_Reads_14_Bit_Size_And_Ignores_Scaling_Bits()
    {
        var key = IvfFrames("vp8-64x48.ivf")[0];
        var copy = key.ToArray();
        copy[6] = 0xff;
        copy[7] = 0xff;
        copy[8] = 0xff;
        copy[9] = 0xff; // width and height 16383, scale 3
        var result = Codecs.Vp8FrameSize(copy);
        Assert.NotNull(result);
        Assert.Equal(16383, result!.Value.Width);
        Assert.Equal(16383, result.Value.Height);
    }

    [Fact]
    public void Vp8FrameSize_Refuses_Keyframe_Without_Start_Code_Or_Too_Short()
    {
        var key = IvfFrames("vp8-64x48.ivf")[0];
        var withoutMarker = key.ToArray();
        withoutMarker[3] = 0;
        Assert.Throws<MalformedStreamException>(() => Codecs.Vp8FrameSize(withoutMarker));

        var tooShort = IvfFrames("vp8-64x48.ivf")[0].Take(8).ToArray();
        Assert.Throws<MalformedStreamException>(() => Codecs.Vp8FrameSize(tooShort));
        Assert.Throws<MalformedStreamException>(() => Codecs.Vp8FrameSize([]));
    }

    // --- VP9 ---------------------------------------------------------------------------------------

    [Theory]
    [InlineData("vp9-p0-64x48.ivf", 64, 48)]
    [InlineData("vp9-p1-64x48.ivf", 64, 48)]
    [InlineData("vp9-p2-100x60.ivf", 100, 60)]
    public void Vp9FrameSizes_Reads_Keyframe_Size_In_Every_Profile(string name, int width, int height)
    {
        var frames = IvfFrames(name);
        var sizes = Codecs.Vp9FrameSizes(frames[0]);
        Assert.Single(sizes);
        Assert.Equal(width, sizes[0].Width);
        Assert.Equal(height, sizes[0].Height);
    }

    [Theory]
    [InlineData("vp9-p0-64x48.ivf")]
    [InlineData("vp9-p1-64x48.ivf")]
    [InlineData("vp9-p2-100x60.ivf")]
    public void Vp9FrameSizes_Answers_Empty_For_Inter_Frame_Taking_Size_From_Reference(string name)
    {
        var frames = IvfFrames(name);
        var sizes = Codecs.Vp9FrameSizes(frames[1]);
        Assert.Empty(sizes);
    }

    [Fact]
    public void Vp9FrameSizes_Reads_Every_Frame_Of_A_Superframe()
    {
        var frames = IvfFrames("vp9-p0-64x48.ivf");
        var key = frames[0];
        var inter = frames[1];
        var super = Superframe(key, inter);
        var sizes = Codecs.Vp9FrameSizes(super);
        Assert.Single(sizes);
        Assert.Equal(64, sizes[0].Width);
        Assert.Equal(48, sizes[0].Height);

        var super2 = Superframe(key, key);
        var sizes2 = Codecs.Vp9FrameSizes(super2);
        Assert.Equal(2, sizes2.Count);
        Assert.Equal(64, sizes2[0].Width);
        Assert.Equal(48, sizes2[0].Height);
        Assert.Equal(64, sizes2[1].Width);
        Assert.Equal(48, sizes2[1].Height);
    }

    [Fact]
    public void Vp9FrameSizes_Refuses_Superframe_Index_Whose_Sizes_Do_Not_Add_Up()
    {
        var frames = IvfFrames("vp9-p0-64x48.ivf");
        var key = frames[0];
        var inter = frames[1];
        var bad = Superframe(key, inter);
        bad[bad.Length - 2] = 0x7f; // the last size's top byte
        Assert.Throws<MalformedStreamException>(() => Codecs.Vp9FrameSizes(bad));
    }

    [Fact]
    public void Vp9FrameSizes_Reads_Intra_Only_Frame_Size_Profile_0()
    {
        var intraOnly = Bits(
            (0b10, 2), // frame_marker
            (0, 1), // profile_low_bit
            (0, 1), // profile_high_bit
            (0, 1), // show_existing_frame
            (1, 1), // frame_type: non-key
            (0, 1), // show_frame
            (0, 1), // error_resilient_mode
            (1, 1), // intra_only
            (0, 2), // reset_frame_context
            (0x498342, 24), // frame_sync_code
            (0xff, 8), // refresh_frame_flags
            (16383, 16), // frame_width_minus_1
            (16383, 16)); // frame_height_minus_1
        var sizes = Codecs.Vp9FrameSizes(intraOnly);
        Assert.Single(sizes);
        Assert.Equal(16384, sizes[0].Width);
        Assert.Equal(16384, sizes[0].Height);
    }

    [Fact]
    public void Vp9FrameSizes_Reads_Explicit_Size_Of_Inter_Frame_That_Changes_Resolution()
    {
        var resized = Bits(
            (0b10, 2),
            (0, 1),
            (0, 1),
            (0, 1), // show_existing_frame
            (1, 1), // non-key
            (1, 1), // show_frame (so no intra_only bit)
            (0, 1), // error_resilient_mode
            (0, 2), // reset_frame_context
            (0x01, 8), // refresh_frame_flags
            (0, 3),
            (0, 1), // LAST: ref_frame_idx, sign_bias
            (1, 3),
            (0, 1), // GOLDEN
            (2, 3),
            (0, 1), // ALTREF
            (0, 1),
            (0, 1),
            (0, 1), // found_ref, three times: none
            (9999, 16), // frame_width_minus_1
            (4999, 16)); // frame_height_minus_1
        var sizes = Codecs.Vp9FrameSizes(resized);
        Assert.Single(sizes);
        Assert.Equal(10000, sizes[0].Width);
        Assert.Equal(5000, sizes[0].Height);
    }

    [Fact]
    public void Vp9FrameSizes_Answers_Empty_For_Frame_That_Shows_Existing_One()
    {
        var showExisting = Bits((0b10, 2), (0, 1), (0, 1), (1, 1), (3, 3));
        var sizes = Codecs.Vp9FrameSizes(showExisting);
        Assert.Empty(sizes);
    }

    [Fact]
    public void Vp9FrameSizes_Reads_Profile_3_With_Reserved_Bit_After_Profile()
    {
        var key = Bits(
            (0b10, 2),
            (1, 1), // profile_low_bit
            (1, 1), // profile_high_bit: profile 3
            (0, 1), // reserved_zero
            (0, 1), // show_existing_frame
            (0, 1), // frame_type: key
            (1, 1), // show_frame
            (0, 1), // error_resilient_mode
            (0x498342, 24),
            (0, 1), // ten_or_twelve_bit
            (7, 3), // color_space: sRGB
            (0, 1), // reserved_zero (profile 1 or 3 with sRGB)
            (639, 16),
            (479, 16));
        var sizes = Codecs.Vp9FrameSizes(key);
        Assert.Single(sizes);
        Assert.Equal(640, sizes[0].Width);
        Assert.Equal(480, sizes[0].Height);
    }

    [Fact]
    public void Vp9FrameSizes_Refuses_Wrong_Frame_Marker_Or_Keyframe_Without_Sync_Code()
    {
        var key = IvfFrames("vp9-p0-64x48.ivf")[0];
        var wrongMarker = new byte[key.Length];
        key.CopyTo(wrongMarker, 0);
        wrongMarker[0] = 0x00;
        wrongMarker[1] = (byte)(wrongMarker[1] ^ 0x10);
        Assert.Throws<MalformedStreamException>(() => Codecs.Vp9FrameSizes(wrongMarker));

        var unsynced = key.ToArray();
        unsynced[1] = (byte)(unsynced[1] ^ 0x10);
        Assert.Throws<MalformedStreamException>(() => Codecs.Vp9FrameSizes(unsynced));
        Assert.Throws<MalformedStreamException>(() => Codecs.Vp9FrameSizes([]));
    }

    // --- H.264 -------------------------------------------------------------------------------------

    [Theory]
    [InlineData("h264-baseline-64x48.264", 64, 48)]
    [InlineData("h264-high-30x18.264", 32, 32)]
    [InlineData("h264-cqm-1280x720.264", 1280, 720)]
    [InlineData("h264-444-64x48.264", 64, 48)]
    [InlineData("h264-high10-64x48.264", 64, 48)]
    public void H264SpsSize_Reads_Coded_Size_In_Whole_Macroblocks(string name, int width, int height)
    {
        var sps = H264Sps(name);
        var size = Codecs.H264SpsSize(sps);
        Assert.Equal(width, size.Width);
        Assert.Equal(height, size.Height);
    }

    [Fact]
    public void H264SpsSize_Refuses_SPS_That_Ends_Before_Size_Or_Non_SPS()
    {
        var sps = H264Sps("h264-cqm-1280x720.264");
        Assert.Throws<MalformedStreamException>(() => Codecs.H264SpsSize(sps.Take(6).ToArray()));
        var pps = NalUnits("h264-baseline-64x48.264").First(n => (n[0] & 0x1f) == 8);
        Assert.Throws<MalformedStreamException>(() => Codecs.H264SpsSize(pps));
    }

    // --- HEVC --------------------------------------------------------------------------------------

    [Theory]
    [InlineData("hevc-main-64x48.hevc", 64, 48)]
    [InlineData("hevc-main-1920x1080.hevc", 1920, 1080)]
    [InlineData("hevc-main10-100x60.hevc", 104, 64)]
    [InlineData("hevc-444-64x48.hevc", 64, 48)]
    public void HevcSpsSize_Reads_Pic_Width_And_Height_In_Luma_Samples(string name, int width, int height)
    {
        var sps = HevcSps(name);
        var size = Codecs.HevcSpsSize(sps);
        Assert.Equal(width, size.Width);
        Assert.Equal(height, size.Height);
    }

    [Fact]
    public void HevcSpsSize_Refuses_SPS_That_Ends_Before_Size_Or_Non_SPS()
    {
        var sps = HevcSps("hevc-main-64x48.hevc");
        Assert.Throws<MalformedStreamException>(() => Codecs.HevcSpsSize(sps.Take(8).ToArray()));
        var vps = NalUnits("hevc-main-64x48.hevc").First(n => (((n[0] >> 1) & 0x3f)) == 32);
        Assert.Throws<MalformedStreamException>(() => Codecs.HevcSpsSize(vps));
    }

    /// <summary>The largest Exp-Golomb width a 32-bit int would wrap to a small or negative size: it must stay huge.</summary>
    [Fact]
    public void H264_size_never_wraps_round()
    {
        var sps = Bits(
            (0x67, 8), (66, 8), (0xC0, 8), (52, 8), // NAL header, baseline, constraints, level
            (1, 1), (1, 1), (0b011, 3), (0b010, 3), (0, 1), // sps id 0, log2_max_frame_num 0, poc type 2, 1 ref, no gaps
            (0, 31), (0xFFFF, 16), (0xFFFF, 16), // pic_width_in_mbs_minus1 = 2^32 - 2
            (1, 1), (1, 1), (1, 1), (0, 1), (0, 1), (1, 1)); // height 1, frame_mbs_only, direct_8x8, no crop, no VUI, stop
        Assert.Equal((4294967295L * 16, 16L), Codecs.H264SpsSize(sps));
    }
}
