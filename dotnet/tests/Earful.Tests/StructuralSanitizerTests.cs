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

    public static TheoryData<string, string, string, bool, bool> Cases()
    {
        var data = new TheoryData<string, string, string, bool, bool>();
        using var json = JsonDocument.Parse(File.ReadAllText(Path.Combine(ContractDir(), "cases.json")));
        foreach (var c in json.RootElement.EnumerateArray())
        {
            data.Add(c.GetProperty("name").GetString()!, c.GetProperty("kind").GetString()!, c.GetProperty("expect").GetString()!,
                c.GetProperty("skipDimensionLimits").GetBoolean(), c.GetProperty("allowMetadataTracks").GetBoolean());
        }

        return data;
    }

    private static FileKind Kind(string kind) => Enum.Parse<FileKind>(kind, ignoreCase: true);

    [Theory]
    [MemberData(nameof(Cases))]
    public void Matches_the_golden_file(string name, string kind, string expect, bool skipDimensionLimits, bool allowMetadataTracks)
    {
        var input = File.ReadAllBytes(Path.Combine(ContractDir(), "cases", $"{name}.input"));
        Assert.Equal(Kind(kind), FileSniffer.Sniff(input));
        var outcome = StructuralSanitizer.Sanitize(Kind(kind), input, FeedbackLimits.Default, skipDimensionLimits, allowMetadataTracks);
        if (expect == "ok")
        {
            Assert.Null(outcome.Error);
            var golden = File.ReadAllBytes(Path.Combine(ContractDir(), "cases", $"{name}.output"));
            Assert.Equal(Convert.ToHexString(golden), Convert.ToHexString(outcome.Bytes!));
            var again = StructuralSanitizer.Sanitize(Kind(kind), outcome.Bytes!, FeedbackLimits.Default, skipDimensionLimits, allowMetadataTracks);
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

    /// <summary>The bytes of the TypeScript sampleFile(kind, 600), so test fixtures match across languages.</summary>
    [Theory]
    [InlineData(FileKind.Png, "89504e470d0a1a0a0000000d4948445200000001000000010800000000000000000000021f49444154292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f5051000000000000000049454e44ae426082")]
    [InlineData(FileKind.Jpeg, "ffd8ffe000104a46494600010100000100010000ffc0000b080001000101011100ffda0008010100003f002b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5fffd9")]
    [InlineData(FileKind.Gif, "474946383961010001000000002c00000000010001000002ff191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1cff1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20213d232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f003b")]
    [InlineData(FileKind.Webp, "52494646500200005745425056503820440200001002009d012a010001001e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fa000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f6061")]
    [InlineData(FileKind.Webm, "1a45dfa3874282847765626d1853806701000000000002401654ae6b97ae95d781018381018685565f565038e086b08101ba8101ec010000000000021b0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000")]
    [InlineData(FileKind.Mp4, "000000146674797069736f6d0000020069736f6d000001366d6f6f760000012e7472616b0000005c746b6864000000030000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000010000000000000000000000000000400000000001000000010000000000ca6d6469610000002168646c7200000000000000007669646500000000000000000000000000000000a16d696e66000000997374626c0000007d7374736400000000000000010000006d6176633100000000000000010000000000000000000000000000000000010001004800000048000000000000000100000000000000000000000000000000000000000000000000000000000000000018ffff00000017617663430142c034ffe100066742c034da7900000000147374636f0000000000000001000001520000010e6d64617400000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000")]
    public void Samples_match_the_TypeScript_ones_and_survive_sanitizing(FileKind kind, string hex)
    {
        var sample = SampleFiles.Create(kind, 600);
        Assert.Equal(hex, Convert.ToHexString(sample), ignoreCase: true);
        foreach (var size in new[] { SampleFiles.MinimumSize(kind), 64, 256, 1000, 70_000 }.Where(n => n >= SampleFiles.MinimumSize(kind)))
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

    /// <summary>ftyp + moov holding <paramref name="depth"/> nested empty trak boxes: the review's stack-overflow file.</summary>
    private static byte[] DeeplyNested(int depth)
    {
        var total = 8 + (depth * 8);
        var output = new byte[20 + total];
        byte[] ftyp = [0, 0, 0, 20, .. "ftypisom"u8, 0, 0, 0, 0, .. "isom"u8];
        ftyp.CopyTo(output, 0);
        System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(output.AsSpan(20), total);
        "moov"u8.CopyTo(output.AsSpan(24));
        for (var i = 0; i < depth; i++)
        {
            System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(output.AsSpan(28 + (i * 8)), total - 8 - (i * 8));
            "trak"u8.CopyTo(output.AsSpan(32 + (i * 8)));
        }

        return output;
    }

    [Theory]
    [InlineData(17)]
    [InlineData(1000)]
    [InlineData(100_000)]
    public void Refuses_deep_nesting_as_malformed_without_exhausting_the_stack(int depth)
    {
        // On a 128 KiB stack, far smaller than any thread's default: the walk is bounded, not just lucky.
        SanitizeOutcome? outcome = null;
        var thread = new Thread(() => outcome = StructuralSanitizer.Sanitize(FileKind.Mp4, DeeplyNested(depth), FeedbackLimits.Default), 128 * 1024);
        thread.Start();
        thread.Join();
        Assert.Equal(MessageKeys.FileMalformed, outcome?.Error);
    }

    [Fact]
    public void Reads_an_eight_byte_pixel_width_as_unsigned()
    {
        var input = File.ReadAllBytes(Path.Combine(ContractDir(), "cases", "webm-pixelwidth-8-bytes.input"));
        Assert.Equal(MessageKeys.FileDimensionsTooLarge, StructuralSanitizer.Sanitize(FileKind.Webm, input, FeedbackLimits.Default).Error);
        var skipped = StructuralSanitizer.Sanitize(FileKind.Webm, input, FeedbackLimits.Default, skipDimensionLimits: true);
        Assert.True(skipped.Width > 0, $"width {skipped.Width}");
    }

    /// <summary>
    /// The review's amplification file: <paramref name="tracks"/> video tracks, each one chunk of
    /// <paramref name="samples"/> fixed-size two-byte samples (a one-byte NAL unit behind a one-byte
    /// length, so every sample is read) at the start of an mdat of 2 x <paramref name="samples"/>
    /// bytes, plus a GPS track (so zeroing runs) whose one sample is the mdat's last byte.
    /// </summary>
    internal static byte[] Amplified(int tracks, int samples)
    {
        static byte[] U32(uint v)
        {
            var o = new byte[4];
            System.Buffers.Binary.BinaryPrimitives.WriteUInt32BigEndian(o, v);
            return o;
        }

        static byte[] Box(string type, params byte[][] parts)
        {
            var body = parts.SelectMany(x => x).ToArray();
            return [.. U32((uint)(body.Length + 8)), .. System.Text.Encoding.ASCII.GetBytes(type), .. body];
        }

        static byte[] Full(string type, params byte[][] parts) => Box(type, [new byte[4], .. parts]);
        byte[] Track(string handler, byte[] entry, int count, int size, int offset) =>
            Box("trak", Full("tkhd", new byte[72], U32(640u << 16), U32(480u << 16)),
                Box("mdia", Full("hdlr", new byte[4], System.Text.Encoding.ASCII.GetBytes(handler), new byte[12]),
                    Box("minf", Box("stbl", Full("stsd", U32(1), entry), Full("stsz", U32((uint)size), U32((uint)count)),
                        Full("stsc", U32(1), U32(1), U32((uint)count), U32(1)), Full("stco", U32(1), U32((uint)offset))))));
        // avcC: baseline, NAL lengths of one byte, libx264's 64 x 48 SPS and its PPS.
        byte[] sps = [0x67, 0x42, 0xC0, 0x0A, 0xD9, 0x04, 0x7B, 0x01, 0x10, 0, 0, 3, 0, 0x10, 0, 0, 3, 1, 0x40, 0xF1, 0x22, 0x64, 0x80];
        var avcC = Box("avcC", [1, 0x42, 0xC0, 0x0A, 0xFC, 0xE1, 0, (byte)sps.Length], sps, [1, 0, 5, 0x68, 0xCB, 0x83, 0xCB, 0x20]);
        var avc1 = Box("avc1", new byte[6], [0, 1], new byte[16], [2, 128, 1, 224], new byte[50], avcC);
        var gpmd = Box("gpmd", new byte[6], [0, 1]);
        byte[] Moov(int dataStart) => Box("moov", [.. Enumerable.Range(0, tracks).Select(_ => Track("vide", avc1, samples, 2, dataStart)), Track("meta", gpmd, 1, 1, dataStart + (2 * samples) - 1)]);
        var ftyp = Box("ftyp", "isom"u8.ToArray(), U32(0), "isom"u8.ToArray());
        var dataStart = ftyp.Length + Moov(0).Length + 8;
        byte[] head = [.. ftyp, .. Moov(dataStart), .. U32((uint)((2 * samples) + 8)), .. "mdat"u8];
        var output = new byte[head.Length + (2 * samples)];
        for (var at = head.Length; at < output.Length; at += 2)
        {
            output[at] = 1;
            output[at + 1] = 0x09; // an access unit delimiter
        }

        head.CopyTo(output, 0);
        return output;
    }

    [Theory]
    [InlineData(8, 8_000_000, MessageKeys.FileMalformed)]
    [InlineData(10, 1_000_000, MessageKeys.FileMalformed)]
    [InlineData(1, 1_000_000, MessageKeys.FileMalformed)] // 1 000 001 samples with the GPS one
    [InlineData(1, 900_000, MessageKeys.FileMetadataTrack)]
    [InlineData(100, 9000, MessageKeys.FileMetadataTrack)]
    public void Declared_sample_counts_never_drive_memory_or_time(int tracks, int samples, string error)
    {
        var bytes = Amplified(tracks, samples);
        var allocatedBefore = GC.GetAllocatedBytesForCurrentThread();
        var clock = System.Diagnostics.Stopwatch.StartNew();
        var outcome = StructuralSanitizer.Sanitize(FileKind.Mp4, bytes, FeedbackLimits.Default);
        var elapsed = clock.ElapsedMilliseconds;
        var allocated = GC.GetAllocatedBytesForCurrentThread() - allocatedBefore;
        Assert.Equal(error, outcome.Error);
        Assert.True(elapsed < 1000, $"took {elapsed} ms");

        // A copy of the file, at most, plus small change: nothing per declared sample.
        Assert.True(allocated < (2L * bytes.Length) + (1024 * 1024), $"allocated {allocated} bytes for {bytes.Length}");
    }

    /// <summary>
    /// overflowingSampleTable() in packages/test-support/src/corpus.ts: a video track declaring 2^32 - 1
    /// samples of 2^32 - 1 bytes, and a GPS sample over its first bytes.
    /// </summary>
    private const string OverflowingSampleTable = "AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAz1tb292AAAAbG12aGQAAAAACRAXHiUsMzpBSE9WXWRrcnmAh46VnKOqsbi/xs3U2+Lp8PcDChEYHyYtNDtCSVBXXmVsc3qBiI+WnaSrsrnAx87V3OPq8fgECxIZICcuNTxDSlFYX2ZtdHuCiZCXnqWsAAABnXRyYWsAAABcdGtoZAAAAAABCA8WHSQrMjlAR05VXGNqcXh/hgAAAAAAAAAAAAAAAAAAAAADChEYHyYtNDtCSVBXXmVsc3qBiI+WnaSrsrnAx87V3OPq8fgCgAAAAWgAAAAAATltZGlhAAAAIG1kaGQAAAAABAsSGSAnLjU8Q0pRWF9mbXR7gokAAAAoaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAEhhbmRsZXIAAAAA6W1pbmYAAADhc3RibAAAAJVzdHNkAAAAAAAAAAEAAACFYXZjMQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAKAAWgASAAAAEgAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABj//wAAAC9hdmNDAULACv/hABdnQsAK2QR7ARAAAAMAEAAAAwFA8SJkgAEABWjLg8sgAAAAHHN0c2MAAAAAAAAAAQAAAAH/////AAAAAQAAABRzdHN6AAAAAP//////////AAAAFHN0Y28AAAAAAAAAAQAAA2EAAAEsdHJhawAAAFx0a2hkAAAAAAEIDxYdJCsyOUBHTlVcY2pxeH+GAAAAAAAAAAAAAAAAAAAAAAMKERgfJi00O0JJUFdeZWxzeoGIj5adpKuyucDHztXc4+rx+AAAAAAAAAAAAAAAyG1kaWEAAAAgbWRoZAAAAAAECxIZICcuNTxDSlFYX2ZtdHuCiQAAAChoZGxyAAAAAAAAAABtZXRhAAAAAAAAAAAAAAAASGFuZGxlcgAAAAB4bWluZgAAAHBzdGJsAAAAIHN0c2QAAAAAAAAAAQAAABBncG1kAAAAAAAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAGHN0c3oAAAAAAAAAAAAAAAEAAAAIAAAAFHN0Y28AAAAAAAAAAQAAA2EAAABIbWRhdAgPFh0kKzI5QEdOVVxjanF4f4aNlJuiqbC3vsXM09rh6O/2AgkQFx4lLDM6QUhPVl1ka3J5gIeOlZyjqrG4v8Y=";

    [Fact]
    public void With_MaxVideoSamples_raised_a_size_times_count_past_2_to_the_64_is_refused_not_wrapped()
    {
        var limits = FeedbackLimits.Default with { MaxVideoSamples = 1L << 40 };
        // Its samples cannot be located, so neither the GPS nor the unused mdat bytes can be zeroed.
        Assert.Equal(MessageKeys.FileMalformed, StructuralSanitizer.Sanitize(FileKind.Mp4, Convert.FromBase64String(OverflowingSampleTable), limits).Error);
    }
}
