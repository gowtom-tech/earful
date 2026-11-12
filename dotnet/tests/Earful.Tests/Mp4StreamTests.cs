using System.Buffers.Binary;
using System.Text;

namespace Earful.Tests;

/// <summary>
/// MP4 codecs, parameter sets, unused mdat bytes and side boxes: the same cases and expectations as
/// the describe block of that name in packages/core/test/sanitize.test.ts.
/// </summary>
public class Mp4StreamTests
{
    private static byte[] Input(string name)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "contract", "sanitize", "cases.json")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return File.ReadAllBytes(Path.Combine(dir.FullName, "contract", "sanitize", "cases", name + ".input"));
    }

    private static SanitizeOutcome Run(string name, bool allowMetadataTracks = false, bool skipDimensionLimits = false) =>
        StructuralSanitizer.Sanitize(FileKind.Mp4, Input(name), FeedbackLimits.Default, skipDimensionLimits, allowMetadataTracks);

    private static string Text(byte[] bytes) => Encoding.Latin1.GetString(bytes);

    /// <summary>
    /// Sanitizing <paramref name="name"/> keeps the file's length and every byte outside the first
    /// mdat's data; inside it, the <paramref name="samples"/> (ranges from the start of the data) are
    /// kept and every other byte is zeroed. Returns the output as text.
    /// </summary>
    private static string KeepsOnlySamples(string name, params (int Start, int End)[] samples)
    {
        var original = Input(name);
        var bytes = Run(name).Bytes!;
        Assert.Equal(original.Length, bytes.Length);
        var at = 0;
        while (Encoding.Latin1.GetString(original, at + 4, 4) != "mdat")
            at += (int)BinaryPrimitives.ReadUInt32BigEndian(original.AsSpan(at));
        var data = at + 8;
        var end = at + (int)BinaryPrimitives.ReadUInt32BigEndian(original.AsSpan(at));
        Assert.Equal("mdat", Encoding.Latin1.GetString(bytes, at + 4, 4));
        Assert.Equal(original[..data], bytes[..data]);
        Assert.Equal(original[end..], bytes[end..]);
        var expected = new byte[end - data];
        foreach (var (s, e) in samples)
            original.AsSpan(data + s, e - s).CopyTo(expected.AsSpan(s));
        Assert.Equal(expected, bytes[data..end]);
        return Text(bytes);
    }

    [Theory]
    [InlineData("mp4-codec-av01")]
    [InlineData("mp4-codec-vp09")]
    [InlineData("mp4-codec-mp4v")]
    [InlineData("mp4-codec-encv")]
    [InlineData("mp4-avc1-no-avcc")]
    [InlineData("mp4-avc1-no-sps")]
    [InlineData("mp4-hvc1-no-sps")]
    [InlineData("mp4-hev1-avcc")]
    [InlineData("mp4-nal-overrun")]
    [InlineData("mp4-tables-unlocatable")]
    [InlineData("mp4-amp-outside-mdat")]
    [InlineData("mp4-ftyp-payload")]
    [InlineData("mp4-styp-payload")]
    [InlineData("mp4-nonvide-codec")]
    [InlineData("mp4-tfhd-track-zero")]
    public void Refuses_metadata_tracks_allowed_or_not(string name)
    {
        Assert.Equal(MessageKeys.FileMalformed, Run(name).Error);
        Assert.Equal(MessageKeys.FileMalformed, Run(name, allowMetadataTracks: true).Error);
    }

    [Theory]
    [InlineData("mp4-avcc-sps-bomb")]
    [InlineData("mp4-hvcc-sps-bomb")]
    [InlineData("mp4-avc3-inband-sps-bomb")]
    [InlineData("mp4-hev1-inband-sps-bomb")]
    [InlineData("mp4-fragmented-sps-bomb")]
    [InlineData("mp4-nonvide-sps-bomb")]
    public void Reads_the_16384_square_SPS_whatever_tkhd_and_the_sample_entry_say(string name)
    {
        Assert.Equal(MessageKeys.FileDimensionsTooLarge, Run(name).Error);

        // The size is all that is wrong with it.
        Assert.True(Run(name, skipDimensionLimits: true).IsValid);
    }

    [Theory]
    [InlineData("mp4-avc3-inband-sps")]
    [InlineData("mp4-fragmented-avc")]
    public void Keeps_in_band_parameter_sets_and_fragments_whose_mdats_are_all_samples(string name)
    {
        var outcome = Run(name);
        Assert.Equal(Input(name), outcome.Bytes);
        Assert.Equal((64, 48), (outcome.Width, outcome.Height));
    }

    [Fact]
    public void Zeroes_a_ZIP_inside_the_mdat_after_the_last_sample() =>
        Assert.DoesNotContain("PK", KeepsOnlySamples("mp4-mdat-zip-after-samples", (0, 32)), StringComparison.Ordinal);

    [Fact]
    public void Zeroes_a_dashcams_GPS_records_between_the_samples()
    {
        // Samples of 20 and 12 bytes, each followed by a 76-byte record.
        var output = KeepsOnlySamples("mp4-mdat-freegps", (0, 20), (96, 108));
        Assert.DoesNotContain("freeGPS", output, StringComparison.Ordinal);
        Assert.DoesNotContain("5320.988", output, StringComparison.Ordinal);
    }

    [Fact]
    public void Zeroes_what_no_trun_sample_covers_in_a_fragments_mdat()
    {
        // Two 20-byte samples, located through tfhd's base_data_offset and the second trun's data_offset.
        var output = KeepsOnlySamples("mp4-fragmented-freegps-zip", (0, 20), (96, 116));
        foreach (var gone in new[] { "freeGPS", "5320.988", "PK" })
            Assert.DoesNotContain(gone, output, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("mp4-text-tx3g")]
    [InlineData("mp4-text-c608")]
    public void Zeroes_text_tracks_like_GPS_and_keeps_them_when_metadata_tracks_are_allowed(string name)
    {
        Assert.DoesNotContain("+53.3498", KeepsOnlySamples(name, (0, 32)), StringComparison.Ordinal);
        Assert.Contains("+53.3498", Text(Run(name, allowMetadataTracks: true).Bytes!), StringComparison.Ordinal);
    }

    [Fact]
    public void Keeps_an_ftyp_of_14_compatible_brands() =>
        Assert.Equal(Input("mp4-ftyp-14-brands")[..72], Run("mp4-ftyp-14-brands").Bytes![..72]);

    [Theory]
    [InlineData("mp4-prft", "prft")]
    [InlineData("mp4-unknown-in-moov", "zzzz")]
    public void Turns_side_and_unknown_boxes_into_zeroed_free_boxes_of_the_same_size(string name, string type)
    {
        var original = Input(name);
        var bytes = Run(name).Bytes!;
        var at = Text(original).IndexOf(type, StringComparison.Ordinal) - 4;
        var size = (int)BinaryPrimitives.ReadUInt32BigEndian(original.AsSpan(at));
        Assert.Equal(original.Length, bytes.Length);
        Assert.Equal("free", Encoding.Latin1.GetString(bytes, at + 4, 4));
        Assert.All(bytes[(at + 8)..(at + size)], b => Assert.Equal(0, b));
        Assert.DoesNotContain(type, Text(bytes), StringComparison.Ordinal);
        Assert.DoesNotContain("PK", Text(bytes), StringComparison.Ordinal);
    }

    [Fact]
    public void Keeps_a_fragmented_file_whose_GPS_track_has_no_samples() =>
        Assert.True(Run("mp4-meta-fragmented-empty").IsValid);
}
