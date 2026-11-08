using System.Text.Json;
using Earful.Testing;

namespace Earful.Tests;

/// <summary>
/// The golden files in contract/sanitize are written by the TypeScript implementation from a corpus
/// crafted in code (packages/test-support/src/corpus.ts). .NET must produce exactly the same bytes.
/// </summary>
public class StructuralSanitizerTests
{
    private static string ContractDir()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "contract", "sanitize", "cases.json")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(dir.FullName, "contract", "sanitize");
    }

    public static TheoryData<string, string, string, bool> Cases()
    {
        var data = new TheoryData<string, string, string, bool>();
        using var json = JsonDocument.Parse(File.ReadAllText(Path.Combine(ContractDir(), "cases.json")));
        foreach (var c in json.RootElement.EnumerateArray())
        {
            data.Add(c.GetProperty("name").GetString()!, c.GetProperty("kind").GetString()!, c.GetProperty("expect").GetString()!,
                c.GetProperty("skipDimensionLimits").GetBoolean());
        }

        return data;
    }

    private static FileKind Kind(string kind) => Enum.Parse<FileKind>(kind, ignoreCase: true);

    [Theory]
    [MemberData(nameof(Cases))]
    public void Matches_the_golden_file(string name, string kind, string expect, bool skipDimensionLimits)
    {
        var input = File.ReadAllBytes(Path.Combine(ContractDir(), "cases", $"{name}.input"));
        Assert.Equal(Kind(kind), FileSniffer.Sniff(input));
        var outcome = StructuralSanitizer.Sanitize(Kind(kind), input, FeedbackLimits.Default, skipDimensionLimits);
        if (expect == "ok")
        {
            Assert.Null(outcome.Error);
            var golden = File.ReadAllBytes(Path.Combine(ContractDir(), "cases", $"{name}.output"));
            Assert.Equal(Convert.ToHexString(golden), Convert.ToHexString(outcome.Bytes!));
            var again = StructuralSanitizer.Sanitize(Kind(kind), outcome.Bytes!, FeedbackLimits.Default, skipDimensionLimits);
            Assert.Equal(Convert.ToHexString(golden), Convert.ToHexString(again.Bytes!));
        }
        else
        {
            Assert.Equal(expect, outcome.Error);
            Assert.Null(outcome.Bytes);
        }
    }

    [Fact]
    public void Reports_sizes_and_frames()
    {
        var dir = Path.Combine(ContractDir(), "cases");
        var png = StructuralSanitizer.Sanitize(FileKind.Png, File.ReadAllBytes(Path.Combine(dir, "png-clean.input")), FeedbackLimits.Default);
        Assert.Equal((4, 3, 1), (png.Width, png.Height, png.Frames));
        var gif = StructuralSanitizer.Sanitize(FileKind.Gif, File.ReadAllBytes(Path.Combine(dir, "gif-comments.input")), FeedbackLimits.Default);
        Assert.Equal(2, gif.Frames);
        var mp4 = StructuralSanitizer.Sanitize(FileKind.Mp4, File.ReadAllBytes(Path.Combine(dir, "mp4-location.input")), FeedbackLimits.Default);
        Assert.Equal((1920, 1080), (mp4.Width, mp4.Height));
        var webm = StructuralSanitizer.Sanitize(FileKind.Webm, File.ReadAllBytes(Path.Combine(dir, "webm-tags.input")), FeedbackLimits.Default);
        Assert.Equal((640, 480), (webm.Width, webm.Height));
    }

    [Fact]
    public void Enforces_custom_limits()
    {
        var png = File.ReadAllBytes(Path.Combine(ContractDir(), "cases", "png-clean.input")); // 4 x 3
        Assert.Equal(MessageKeys.FileDimensionsTooLarge, StructuralSanitizer.Sanitize(FileKind.Png, png, FeedbackLimits.Default with { MaxDimension = 3 }).Error);
        Assert.Equal(MessageKeys.FileDimensionsTooLarge, StructuralSanitizer.Sanitize(FileKind.Png, png, FeedbackLimits.Default with { MaxPixels = 11 }).Error);
        Assert.True(StructuralSanitizer.Sanitize(FileKind.Png, png, FeedbackLimits.Default with { MaxDimension = 4, MaxPixels = 12 }).IsValid);
        var gif = File.ReadAllBytes(Path.Combine(ContractDir(), "cases", "gif-comments.input"));
        Assert.Equal(MessageKeys.FileTooManyFrames, StructuralSanitizer.Sanitize(FileKind.Gif, gif, FeedbackLimits.Default with { MaxFrames = 1 }).Error);
    }

    /// <summary>The bytes of the TypeScript sampleFile(kind, 300), so test fixtures match across languages.</summary>
    [Theory]
    [InlineData(FileKind.Png, "89504e470d0a1a0a0000000d494844520000000100000001080000000000000000000000f349444154292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20000000000000000049454e4400000000")]
    [InlineData(FileKind.Jpeg, "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffda0008010100003f002b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2effd9")]
    [InlineData(FileKind.Gif, "474946383961010001000000002c00000000010001000002ff191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c111e1f202122232425262728292a2b2c2d2e003b")]
    [InlineData(FileKind.Webp, "52494646240100005745425056503820180100001002009d012a010001001e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30")]
    [InlineData(FileKind.Webm, "1a45dfa3874282847765626d185380670100000000000114ec010000000000010b000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000")]
    [InlineData(FileKind.Mp4, "000000146674797069736f6d0000020069736f6d000000086d6f6f76000001106d6461742425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30")]
    public void Samples_match_the_TypeScript_ones_and_survive_sanitizing(FileKind kind, string hex)
    {
        var sample = SampleFiles.Create(kind, 300);
        Assert.Equal(hex, Convert.ToHexString(sample), ignoreCase: true);
        foreach (var size in new[] { 64, 256, 1000, 70_000 })
        {
            var bytes = SampleFiles.Create(kind, size);
            Assert.Equal(size, bytes.Length);
            Assert.Equal(Convert.ToHexString(bytes), Convert.ToHexString(StructuralSanitizer.Sanitize(kind, bytes, FeedbackLimits.Default).Bytes!));
        }
    }

    [Fact]
    public void Samples_refuse_sizes_they_cannot_build()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => SampleFiles.Create(FileKind.Png, 10));
        Assert.Throws<ArgumentOutOfRangeException>(() => SampleFiles.Create(FileKind.Webp, 65));
    }
}
