using System.Buffers.Binary;
using System.Text;
using Earful.SkiaSharp;
using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;
using SkiaSharp;

namespace Earful.Tests;

/// <summary>
/// Real pictures, made by Skia itself (plus EXIF spliced in the way phones write it), through the
/// structural sanitizer and the re-encoder.
/// </summary>
public class SkiaReencoderTests
{
    private const int W = 48;
    private const int H = 32;

    private static SKBitmap Pattern()
    {
        var bitmap = new SKBitmap(new SKImageInfo(W, H, SKColorType.Rgba8888, SKAlphaType.Unpremul));
        for (var y = 0; y < H; y++)
        {
            for (var x = 0; x < W; x++)
                bitmap.SetPixel(x, y, new SKColor((byte)(x * 5), (byte)(y * 7), (byte)(x < W / 2 ? 200 : 40)));
        }

        return bitmap;
    }

    private static byte[] Encode(SKEncodedImageFormat format, int quality = 92)
    {
        using var bitmap = Pattern();
        using var data = bitmap.Encode(format, quality);
        return data.ToArray();
    }

    private static byte[] Chunk(string type, byte[] data)
    {
        var header = new byte[8];
        Encoding.ASCII.GetBytes(type).CopyTo(header, 0);
        BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(4), (uint)data.Length);
        return [.. header, .. data, .. (data.Length % 2 == 1 ? new byte[1] : [])];
    }

    /// <summary>A big-endian EXIF block with Make, an orientation and a GPS position.</summary>
    private static byte[] Tiff(int orientation)
    {
        var t = new List<byte>();
        void U16(int v) => t.AddRange([(byte)(v >> 8), (byte)v]);
        void U32(int v) => t.AddRange([(byte)(v >> 24), (byte)(v >> 16), (byte)(v >> 8), (byte)v]);
        t.AddRange("MM\0*"u8.ToArray());
        U32(8);
        U16(3);
        U16(0x010F); U16(2); U32(6); U32(50);
        U16(0x0112); U16(3); U32(1); U16(orientation); U16(0);
        U16(0x8825); U16(4); U32(1); U32(56);
        U32(0);
        t.AddRange("Phone\0"u8.ToArray());
        U16(2);
        U16(0x0001); U16(2); U32(2); t.AddRange("N\0\0\0"u8.ToArray());
        U16(0x0002); U16(5); U32(3); U32(86);
        U32(0);
        foreach (var (n, d) in new[] { (53, 1), (20, 1), (5928, 100) })
        {
            U32(n);
            U32(d);
        }

        return [.. t];
    }

    private static byte[] JpegWithExif(int orientation)
    {
        var jpeg = Encode(SKEncodedImageFormat.Jpeg);
        var exif = (byte[])[.. "Exif\0\0"u8.ToArray(), .. Tiff(orientation)];
        var length = exif.Length + 2;
        return [0xFF, 0xD8, 0xFF, 0xE1, (byte)(length >> 8), (byte)length, .. exif, .. jpeg[2..]];
    }

    private static byte[] WebpWithExif(bool lossless)
    {
        byte[] simple;
        using (var bitmap = Pattern())
        using (var pixmap = bitmap.PeekPixels())
        {
            var compression = lossless ? SKWebpEncoderCompression.Lossless : SKWebpEncoderCompression.Lossy;
            simple = pixmap.Encode(new SKWebpEncoderOptions(compression, lossless ? 100 : 90))!.ToArray();
        }

        var image = simple[12..]; // the VP8 or VP8L chunk
        byte[] vp8x = [0x08, 0, 0, 0, (W - 1) & 0xFF, (W - 1) >> 8, 0, (H - 1) & 0xFF, (H - 1) >> 8, 0];
        var body = (byte[])[.. "WEBP"u8.ToArray(), .. Chunk("VP8X", vp8x), .. image, .. Chunk("EXIF", Tiff(1))];
        var head = new byte[8];
        "RIFF"u8.CopyTo(head);
        BinaryPrimitives.WriteUInt32LittleEndian(head.AsSpan(4), (uint)body.Length);
        return [.. head, .. body];
    }

    /// <summary>The classic 1x1 GIF, twice (two frames), with a comment.</summary>
    private static byte[] GifWithComment()
    {
        byte[] frame = [0x21, 0xF9, 4, 0, 10, 0, 0, 0, 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0];
        return [.. "GIF89a"u8.ToArray(), 1, 0, 1, 0, 0x80, 0, 0, 0xFF, 0xFF, 0xFF, 0, 0, 0,
            0x21, 0xFE, 9, .. "Main St 1"u8.ToArray(), 0, .. frame, .. frame, 0x3B];
    }

    public static TheoryData<string> RealFiles() => ["png", "jpeg-exif", "webp-exif", "webp-lossless-exif", "gif"];

    private static byte[] Real(string name) => name switch
    {
        "png" => Encode(SKEncodedImageFormat.Png),
        "jpeg-exif" => JpegWithExif(6),
        "webp-exif" => WebpWithExif(lossless: false),
        "webp-lossless-exif" => WebpWithExif(lossless: true),
        "gif" => GifWithComment(),
        _ => throw new ArgumentOutOfRangeException(nameof(name)),
    };

    private static byte[] Structural(byte[] bytes)
    {
        var outcome = StructuralSanitizer.Sanitize(FileSniffer.Sniff(bytes)!.Value, bytes, FeedbackLimits.Default);
        Assert.Null(outcome.Error);
        return outcome.Bytes!;
    }

    private static uint[] Pixels(byte[] bytes)
    {
        using var bitmap = SKBitmap.Decode(bytes) ?? throw new InvalidDataException("Skia cannot decode it");
        using var rgba = new SKBitmap(new SKImageInfo(bitmap.Width, bitmap.Height, SKColorType.Rgba8888, SKAlphaType.Unpremul));
        Assert.True(bitmap.CopyTo(rgba, SKColorType.Rgba8888));
        return System.Runtime.InteropServices.MemoryMarshal.Cast<byte, uint>(rgba.GetPixelSpan()).ToArray();
    }

    private static double Difference(uint[] a, uint[] b)
    {
        Assert.Equal(a.Length, b.Length);
        double sum = 0;
        for (var i = 0; i < a.Length; i++)
        {
            for (var shift = 0; shift < 24; shift += 8)
                sum += Math.Abs((int)((a[i] >> shift) & 0xFF) - (int)((b[i] >> shift) & 0xFF));
        }

        return sum / (a.Length * 3);
    }

    private static AcceptedFile File(byte[] bytes) => new(0, FileSniffer.Sniff(bytes)!.Value, bytes);

    private static readonly SanitizeContext Context = new(FeedbackLimits.Default);

    [Theory]
    [MemberData(nameof(RealFiles))]
    public void Structural_sanitizing_leaves_real_files_decoding_to_the_same_pixels(string name)
    {
        var original = Real(name);
        var cleaned = Structural(original);
        Assert.Equal(Pixels(original), Pixels(cleaned));
        var text = Encoding.Latin1.GetString(cleaned);
        Assert.DoesNotContain("Phone", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Main St", text, StringComparison.Ordinal);
    }

    [Fact]
    public void Structural_sanitizing_keeps_only_the_orientation_of_a_phone_photo()
    {
        var cleaned = Structural(JpegWithExif(6));
        using var codec = SKCodec.Create(SKData.CreateCopy(cleaned));
        Assert.Equal(SKEncodedOrigin.RightTop, codec.EncodedOrigin);
    }

    [Theory]
    [InlineData("png", 0)]
    [InlineData("webp-lossless-exif", 0)]
    [InlineData("webp-exif", 8)]
    public async Task Reencodes_in_the_same_format_with_the_same_picture(string name, double tolerance)
    {
        var input = Structural(Real(name));
        var output = await new SkiaReencoder().SanitizeAsync(File(input), Context, TestContext.Current.CancellationToken);
        Assert.Equal(FileSniffer.Sniff(input), FileSniffer.Sniff(output.Bytes));
        Assert.DoesNotContain("EXIF", Encoding.Latin1.GetString(output.Bytes), StringComparison.Ordinal);
        Assert.True(Difference(Pixels(input), Pixels(output.Bytes)) <= tolerance);
    }

    [Fact]
    public async Task Reencodes_a_png_compressed_not_raw()
    {
        // A screenshot is mostly flat colour: compressed it is tiny, raw it is width x height x 4.
        using var bitmap = new SKBitmap(new SKImageInfo(1920, 1080, SKColorType.Rgba8888, SKAlphaType.Unpremul));
        bitmap.Erase(new SKColor(240, 240, 245));
        using (var canvas = new SKCanvas(bitmap))
        using (var paint = new SKPaint { Color = new SKColor(30, 90, 200) })
            canvas.DrawRect(100, 100, 600, 300, paint);
        using var data = bitmap.Encode(SKEncodedImageFormat.Png, 100);
        var input = Structural(data.ToArray());

        var output = await new SkiaReencoder().SanitizeAsync(File(input), Context, TestContext.Current.CancellationToken);

        Assert.Equal(FileKind.Png, FileSniffer.Sniff(output.Bytes));
        Assert.True(output.Bytes.Length < 200_000, $"re-encoded PNG is {output.Bytes.Length} bytes for {input.Length} in");
        Assert.Equal(0, Difference(Pixels(input), Pixels(output.Bytes)));
    }

    [Fact]
    public async Task Applies_the_jpeg_orientation_to_the_pixels()
    {
        var input = Structural(JpegWithExif(6));
        var output = await new SkiaReencoder().SanitizeAsync(File(input), Context, TestContext.Current.CancellationToken);
        Assert.DoesNotContain("Exif", Encoding.Latin1.GetString(output.Bytes), StringComparison.Ordinal);
        using var decoded = SKBitmap.Decode(output.Bytes);
        Assert.Equal((H, W), (decoded.Width, decoded.Height));
        // Rotated 90 degrees clockwise: the source's bottom-left corner is now top-left.
        using var source = SKBitmap.Decode(Encode(SKEncodedImageFormat.Png));
        AssertClose(source.GetPixel(0, H - 1), decoded.GetPixel(0, 0));
        AssertClose(source.GetPixel(W - 1, 0), decoded.GetPixel(H - 1, W - 1));
    }

    private static void AssertClose(SKColor expected, SKColor actual)
    {
        Assert.InRange(Math.Abs(expected.Red - actual.Red), 0, 24);
        Assert.InRange(Math.Abs(expected.Green - actual.Green), 0, 24);
        Assert.InRange(Math.Abs(expected.Blue - actual.Blue), 0, 24);
    }

    [Theory]
    [InlineData(SKEncodedOrigin.TopLeft, "ABC|DEF")]
    [InlineData(SKEncodedOrigin.TopRight, "CBA|FED")]
    [InlineData(SKEncodedOrigin.BottomRight, "FED|CBA")]
    [InlineData(SKEncodedOrigin.BottomLeft, "DEF|ABC")]
    [InlineData(SKEncodedOrigin.LeftTop, "AD|BE|CF")]
    [InlineData(SKEncodedOrigin.RightTop, "DA|EB|FC")]
    [InlineData(SKEncodedOrigin.RightBottom, "FC|EB|DA")]
    [InlineData(SKEncodedOrigin.LeftBottom, "CF|BE|AD")]
    public void Orients_each_of_the_eight_exif_orientations(SKEncodedOrigin origin, string expected)
    {
        // A 3 x 2 picture whose pixels are the letters ABC over DEF (in the red channel).
        using var source = new SKBitmap(new SKImageInfo(3, 2, SKColorType.Rgba8888, SKAlphaType.Unpremul));
        for (var i = 0; i < 6; i++)
            source.SetPixel(i % 3, i / 3, new SKColor((byte)('A' + i), 0, 0));
        using var oriented = SkiaReencoder.Orient(source, origin);
        var rows = Enumerable.Range(0, oriented.Height)
            .Select(y => new string([.. Enumerable.Range(0, oriented.Width).Select(x => (char)oriented.GetPixel(x, y).Red)]));
        Assert.Equal(expected, string.Join('|', rows));
    }

    [Fact]
    public async Task Gif_is_checked_by_decoding_and_kept_animated()
    {
        var input = Structural(GifWithComment());
        var output = await new SkiaReencoder().SanitizeAsync(File(input), Context, TestContext.Current.CancellationToken);
        Assert.Equal(input, output.Bytes);
        using var codec = SKCodec.Create(SKData.CreateCopy(output.Bytes));
        Assert.Equal(2, codec.FrameCount);
    }

    /// <summary>Two frames; the second one's LZW codes are invalid (Skia: ErrorInInput on that frame only).</summary>
    private static byte[] GifWithBrokenSecondFrame()
    {
        byte[] good = [0x21, 0xF9, 4, 0, 10, 0, 0, 0, 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0];
        byte[] broken = [0x21, 0xF9, 4, 0, 10, 0, 0, 0, 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 3, 0xFF, 0xFF, 0xFF, 0];
        return [.. "GIF89a"u8.ToArray(), 1, 0, 1, 0, 0x80, 0, 0, 0xFF, 0xFF, 0xFF, 0, 0, 0, .. good, .. broken, 0x3B];
    }

    [Fact]
    public async Task Withholds_an_animation_whose_later_frame_does_not_decode()
    {
        var input = Structural(GifWithBrokenSecondFrame());
        using (var codec = SKCodec.Create(SKData.CreateCopy(input)))
        {
            // The first frame alone decodes: only decoding every frame finds the broken one.
            Assert.Equal(2, codec.FrameCount);
            using var first = new SKBitmap(new SKImageInfo(1, 1, SKColorType.Rgba8888, SKAlphaType.Unpremul));
            Assert.Equal(SKCodecResult.Success, codec.GetPixels(first.Info, first.GetPixels(), new SKCodecOptions(0)));
        }

        await Assert.ThrowsAsync<InvalidDataException>(() => new SkiaReencoder().SanitizeAsync(File(input), Context, TestContext.Current.CancellationToken));
    }

    /// <summary>
    /// A 2x2 canvas with three 1x1 frames at different places, so each builds on the last; the middle
    /// one is disposed with "restore to previous" (GCE disposal 3), so the third needs the first.
    /// </summary>
    private static byte[] GifWithRestorePrevious()
    {
        static byte[] Frame(byte disposal, byte x, byte y) =>
            [0x21, 0xF9, 4, (byte)(disposal << 2), 10, 0, 0, 0, 0x2C, x, 0, y, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0];
        return [.. "GIF89a"u8.ToArray(), 2, 0, 2, 0, 0x80, 0, 0, 0xFF, 0xFF, 0xFF, 0, 0, 0, .. Frame(1, 0, 0), .. Frame(3, 1, 0), .. Frame(1, 0, 1), 0x3B];
    }

    [Fact]
    public async Task Decodes_frames_after_a_restore_previous_frame()
    {
        var input = Structural(GifWithRestorePrevious());
        var output = await new SkiaReencoder().SanitizeAsync(File(input), Context, TestContext.Current.CancellationToken);
        Assert.Equal(input, output.Bytes);
    }

    [Fact]
    public async Task Refuses_animations_over_the_total_pixel_budget_before_decoding()
    {
        var input = Structural(GifWithRestorePrevious()); // 3 frames x 2 x 2 = 12 pixels
        var limits = FeedbackLimits.Default with { MaxAnimationPixels = 11 };
        var error = await Assert.ThrowsAsync<InvalidDataException>(() =>
            new SkiaReencoder().SanitizeAsync(File(input), new SanitizeContext(limits), TestContext.Current.CancellationToken));
        Assert.Contains("frames", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Refuses_more_pixels_than_the_limit()
    {
        var input = Structural(Encode(SKEncodedImageFormat.Png));
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            new SkiaReencoder().SanitizeAsync(File(input), new SanitizeContext(FeedbackLimits.Default with { MaxPixels = 100 }), TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task Throws_on_pixel_data_that_does_not_decode()
    {
        var png = Structural(Encode(SKEncodedImageFormat.Png));
        var idat = Encoding.Latin1.GetString(png).IndexOf("IDAT", StringComparison.Ordinal);
        png.AsSpan(idat + 4, 30).Fill(0x41);
        await Assert.ThrowsAsync<InvalidDataException>(() => new SkiaReencoder().SanitizeAsync(File(png), Context, TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task Passes_videos_through()
    {
        var video = new AcceptedFile(0, FileKind.Mp4, SampleFiles.Create(FileKind.Mp4));
        Assert.Same(video, await new SkiaReencoder().SanitizeAsync(video, Context, TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task Plugs_into_the_service_re_encoding_good_files_and_withholding_broken_ones()
    {
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();
        var services = new ServiceCollection();
        services.AddEarful()
            .AddStore(_ => new MemoryFeedbackStore())
            .AddFileStore(_ => files)
            .AddNotifier(_ => notifier)
            .UseDispatcher(InlineDispatcher.Instance)
            .AddSkiaReencoder();
        await using var provider = services.BuildServiceProvider();
        var broken = Encode(SKEncodedImageFormat.Png);
        var idat = Encoding.Latin1.GetString(broken).IndexOf("IDAT", StringComparison.Ordinal);
        broken.AsSpan(idat + 4, 30).Fill(0x41);
        await provider.GetRequiredService<FeedbackService>().SubmitAsync(
            new RawSubmission { Message = "x", Files = [JpegWithExif(6), broken] }, cancellationToken: TestContext.Current.CancellationToken);
        var stored = Assert.Single(files.Files).Value.Bytes;
        Assert.DoesNotContain("Phone", Encoding.Latin1.GetString(stored), StringComparison.Ordinal);
        Assert.Equal("1 picture; 1 file withheld (could not be sanitized)", Assert.Single(notifier.Notifications).FilesNote);
    }
}
