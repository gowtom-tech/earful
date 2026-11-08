using System.Buffers.Binary;
using System.Diagnostics;
using System.Text.Json;
using Earful.Testing;
using SkiaSharp;

namespace Earful.Tests;

/// <summary>
/// Mutation fuzzing of the structural sanitizer: the same mutations as the TypeScript fuzzer
/// (packages/test-support/src/fuzz.ts), from a seeded System.Random, over the crafted corpus, its
/// golden outputs, samples and real Skia-made pictures. Fixed seeds and a time box by default; set
/// EARFUL_FUZZ_SEED, EARFUL_FUZZ_RUNS and EARFUL_FUZZ_SECONDS for a long run (CONTRIBUTING.md).
/// </summary>
public class StructuralSanitizerFuzzTests
{
    private const int GrowthBound = 64;
    private const int HangMilliseconds = 2000;

    private static readonly int Seed = int.Parse(Environment.GetEnvironmentVariable("EARFUL_FUZZ_SEED") ?? "20261108", System.Globalization.CultureInfo.InvariantCulture);
    private static readonly int Runs = int.Parse(Environment.GetEnvironmentVariable("EARFUL_FUZZ_RUNS") ?? "1500", System.Globalization.CultureInfo.InvariantCulture);

    // Long runs also try the heaviest inputs (100 000-level nests, 400 KB amplified files); the default
    // run keeps to smaller ones so dotnet test stays quick. Targeted tests cover those shapes at full size.
    private static readonly bool Heavy = Runs > 1500;
    private static readonly TimeSpan TimeBox = TimeSpan.FromSeconds(double.Parse(Environment.GetEnvironmentVariable("EARFUL_FUZZ_SECONDS") ?? "4", System.Globalization.CultureInfo.InvariantCulture));

    private static readonly uint[] EdgeValues = [0, 1, 2, 3, 7, 8, 9, 16, 0xFF, 0x100, 0xFFFF, 0x10000, 0x7FFFFFFF, 0x80000000, 0xFFFFFFF0, 0xFFFFFFFF];

    private static string ContractDir()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "contract", "sanitize", "cases.json")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(dir.FullName, "contract", "sanitize");
    }

    private static byte[] Skia(SKEncodedImageFormat format)
    {
        using var bitmap = new SKBitmap(new SKImageInfo(40, 24, SKColorType.Rgba8888, SKAlphaType.Unpremul));
        for (var y = 0; y < 24; y++)
        {
            for (var x = 0; x < 40; x++)
                bitmap.SetPixel(x, y, new SKColor((byte)(x * 6), (byte)(y * 9), 120));
        }

        using var data = bitmap.Encode(format, 90);
        return data.ToArray();
    }

    private static List<byte[]> SeedsOf(FileKind kind)
    {
        var seeds = new List<byte[]> { SampleFiles.Create(kind), SampleFiles.Create(kind, 600) };
        using var json = JsonDocument.Parse(File.ReadAllText(Path.Combine(ContractDir(), "cases.json")));
        foreach (var c in json.RootElement.EnumerateArray())
        {
            if (!string.Equals(c.GetProperty("kind").GetString(), kind.ToString(), StringComparison.OrdinalIgnoreCase))
                continue;
            var name = c.GetProperty("name").GetString()!;
            seeds.Add(File.ReadAllBytes(Path.Combine(ContractDir(), "cases", $"{name}.input")));
            var output = Path.Combine(ContractDir(), "cases", $"{name}.output");
            if (File.Exists(output))
                seeds.Add(File.ReadAllBytes(output));
        }

        if (kind == FileKind.Png)
            seeds.Add(Skia(SKEncodedImageFormat.Png));
        if (kind == FileKind.Jpeg)
            seeds.Add(Skia(SKEncodedImageFormat.Jpeg));
        if (kind == FileKind.Webp)
            seeds.Add(Skia(SKEncodedImageFormat.Webp));
        return seeds;
    }

    /// <summary>Where the file's own pieces start, best effort (the same walk as the TypeScript fuzzer).</summary>
    private static List<int> Boundaries(FileKind kind, byte[] b)
    {
        var starts = new SortedSet<int> { 0 };
        void Add(long n)
        {
            if (n > 0 && n < b.Length)
                starts.Add((int)n);
        }

        uint Be(long i) => i + 4 <= b.Length ? BinaryPrimitives.ReadUInt32BigEndian(b.AsSpan((int)i)) : 0;
        uint Le(long i) => i + 4 <= b.Length ? BinaryPrimitives.ReadUInt32LittleEndian(b.AsSpan((int)i)) : 0;
        switch (kind)
        {
            case FileKind.Png:
                for (long p = 8; p + 8 <= b.Length; p += 12 + (long)Be(p))
                    Add(p);
                break;
            case FileKind.Jpeg:
                for (var i = 2; i + 1 < b.Length; i++)
                {
                    var m = b[i + 1];
                    if (b[i] == 0xFF && m != 0 && m != 0xFF && m is not (>= 0xD0 and <= 0xD7))
                        Add(i);
                }

                break;
            case FileKind.Webp:
                for (long p = 12; p + 8 <= b.Length; p += 8 + (long)Le(p + 4) + (Le(p + 4) & 1))
                    Add(p);
                break;
            case FileKind.Mp4:
                for (long p = 0; p + 8 <= b.Length && Be(p) >= 8; p += Be(p))
                    Add(p);
                break;
            default:
                for (var i = 1; i + 4 <= b.Length; i++)
                {
                    if (Be(i) is 0x18538067 or 0x1549A966 or 0x1654AE6B or 0x1F43B675 or 0x1254C367 or 0x1941A469 || b[i] is 0xA3 or 0xE7 or 0x2C or 0x21)
                        Add(i);
                }

                break;
        }

        return [.. starts];
    }

    private static int Protected(FileKind kind, byte[] b) => kind switch
    {
        FileKind.Png => 8,
        FileKind.Jpeg => 3,
        FileKind.Gif => 6,
        FileKind.Webp or FileKind.Mp4 => 12,
        _ => Math.Max(1, b.AsSpan(0, Math.Min(64, b.Length)).IndexOf("webm"u8) + 4),
    };

    /// <summary>One to five mutations, never touching the bytes the sniffer reads.</summary>
    private static byte[] Mutate(FileKind kind, byte[] seed, Random random)
    {
        var b = seed.ToList();
        var lo = Protected(kind, seed);
        var count = random.Next(1, 6);
        for (var n = 0; n < count && b.Count > lo + 1; n++)
        {
            int At() => lo + random.Next(b.Count - lo);
            List<(int Start, int End)> Pieces()
            {
                var s = Boundaries(kind, [.. b]);
                var all = s.Select((start, i) => (start, i + 1 < s.Count ? s[i + 1] : b.Count)).ToList();
                return all.Count > 1 ? all.Skip(1).ToList() : all;
            }

            switch (random.Next(12))
            {
                case 0:
                    {
                        var i = At();
                        b[i] ^= (byte)(1 << random.Next(8));
                        break;
                    }

                case 1:
                    b[At()] = new byte[] { 0, 0xFF, 0x80, 0x01, 0x7F }[random.Next(5)];
                    break;
                case 2:
                    b = b.Take(Math.Max(lo + 1, At())).ToList();
                    break;
                case 3:
                case 4:
                    {
                        var width = random.Next(2) == 0 ? 4 : 2;
                        if (b.Count - lo < width)
                            break;
                        var p = lo + random.Next(b.Count - lo - width + 1);
                        var value = random.Next(3) == 0 ? (uint)random.Next() : EdgeValues[random.Next(EdgeValues.Length)];
                        var bytes = new byte[4];
                        if (random.Next(2) == 0)
                            BinaryPrimitives.WriteUInt32BigEndian(bytes, value);
                        else
                            BinaryPrimitives.WriteUInt32LittleEndian(bytes, value);
                        for (var k = 0; k < width; k++)
                            b[p + k] = bytes[width == 4 ? k : k + 2];
                        break;
                    }

                case 5:
                    {
                        var list = Pieces();
                        var (s, e) = list[random.Next(list.Count)];
                        var to = Math.Max(lo, list[random.Next(list.Count)].Start);
                        b.InsertRange(to, b.GetRange(s, e - s));
                        break;
                    }

                case 6:
                    {
                        var list = Pieces();
                        int i = random.Next(list.Count), j = random.Next(list.Count);
                        if (i == j)
                            break;
                        if (i > j)
                            (i, j) = (j, i);
                        var (s1, e1) = list[i];
                        var (s2, e2) = list[j];
                        if (s1 < lo)
                            break;
                        b = [.. b.Take(s1), .. b.Skip(s2).Take(e2 - s2), .. b.Skip(e1).Take(s2 - e1), .. b.Skip(s1).Take(e1 - s1), .. b.Skip(e2)];
                        break;
                    }

                case 7:
                    {
                        var list = Pieces();
                        var (s, e) = list[random.Next(list.Count)];
                        if (s >= lo && list.Count > 1)
                            b.RemoveRange(s, e - s);
                        break;
                    }

                case 10:
                    {
                        var values = new uint[] { 1, 999_999, 1_000_000, 1_000_001, 0x10000000, 0x7FFFFFFF, 0xFFFFFFFF };
                        var list = Pieces();
                        b = [.. Amplify(kind, [.. b], list[random.Next(list.Count)], random.Next(), values[random.Next(values.Length)], random.Next(3))];
                        break;
                    }

                case 9:
                    {
                        var sizes = Enumerable.Range(0, random.Next(1, 5)).Select(_ => random.Next(0, 40)).ToArray();
                        var chunk = random.Next(3) switch { 0 => (uint)random.Next(0, b.Count + 16), 1 => EdgeValues[random.Next(EdgeValues.Length)], _ => (uint)Math.Max(0, b.Count - random.Next(1, 64)) };
                        b = [.. WithMetadataTrack([.. b], sizes, chunk, random.Next(2) == 0 ? "meta" : "camm")];
                        break;
                    }

                case 8:
                    {
                        var depths = Heavy ? new[] { 100, 1000, 20_000, 100_000 } : new[] { 100, 1000 };
                        var depth = random.Next(2) == 0 ? random.Next(1, 25) : depths[random.Next(depths.Length)];
                        var list = Pieces();
                        b = [.. Nest(kind, [.. b], list[random.Next(list.Count)], depth)];
                        break;
                    }

                default:
                    {
                        var bytes = new byte[random.Next(1, 13)];
                        random.NextBytes(bytes);
                        b.InsertRange(At(), bytes);
                        break;
                    }
            }
        }

        return [.. b];
    }

    // Containers every walker descends into (udta and meta are neutralised, not walked).
    private static readonly string[] Mp4Chain = ["trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex", "traf"];

    /// <summary>
    /// Deep nesting with consistent sizes, as in the TypeScript fuzzer: containers appended inside moov
    /// (MP4), nested TrackEntry elements at the end of the file (WebM), or the piece repeated.
    /// </summary>
    private static byte[] Nest(FileKind kind, byte[] b, (int Start, int End) piece, int depth)
    {
        if (kind == FileKind.Mp4)
        {
            for (long p = 0; p + 8 <= b.Length;)
            {
                long size = BinaryPrimitives.ReadUInt32BigEndian(b.AsSpan((int)p));
                if (size < 8)
                    break;
                if (b.AsSpan((int)p + 4, 4).SequenceEqual("moov"u8) && p + size <= b.Length)
                {
                    var chain = new byte[depth * 8];
                    for (var i = 0; i < depth; i++)
                    {
                        BinaryPrimitives.WriteUInt32BigEndian(chain.AsSpan(i * 8), (uint)((depth - i) * 8));
                        System.Text.Encoding.ASCII.GetBytes(Mp4Chain[i % Mp4Chain.Length]).CopyTo(chain, (i * 8) + 4);
                    }

                    byte[] output = [.. b.AsSpan(0, (int)(p + size)), .. chain, .. b.AsSpan((int)(p + size))];
                    BinaryPrimitives.WriteUInt32BigEndian(output.AsSpan((int)p), (uint)(size + chain.Length));
                    return output;
                }

                p += size;
            }

            return b;
        }

        if (kind == FileKind.Webm)
        {
            var chain = new byte[4 + 8 + (depth * 9)];
            byte[] head = [0x16, 0x54, 0xAE, 0x6B, 0x01];
            head.CopyTo(chain, 0);
            BinaryPrimitives.WriteUInt32BigEndian(chain.AsSpan(8), (uint)(depth * 9));
            for (var i = 0; i < depth; i++)
            {
                chain[12 + (i * 9)] = 0xAE;
                chain[13 + (i * 9)] = 0x01;
                BinaryPrimitives.WriteUInt32BigEndian(chain.AsSpan(17 + (i * 9)), (uint)((depth - i - 1) * 9));
            }

            return [.. b, .. chain];
        }

        var length = Math.Max(1, piece.End - piece.Start);
        var copies = Math.Min(depth, Math.Max(1, 200_000 / length));
        var result = new List<byte>(b.Length + (copies * length));
        result.AddRange(b.AsSpan(0, piece.End).ToArray());
        for (var i = 0; i < copies; i++)
            result.AddRange(b.AsSpan(piece.Start, piece.End - piece.Start).ToArray());
        result.AddRange(b.AsSpan(piece.End).ToArray());
        return [.. result];
    }

    /// <summary>
    /// Appends inside moov a timed-metadata track whose one chunk sits at <paramref name="chunk"/>
    /// with the given sample sizes: anywhere, so zeroing must check mdat bounds and media overlap.
    /// </summary>
    private static byte[] WithMetadataTrack(byte[] b, int[] sizes, uint chunk, string handler)
    {
        static byte[] Box(string type, params byte[][] parts)
        {
            var body = parts.SelectMany(x => x).ToArray();
            var output = new byte[8 + body.Length];
            BinaryPrimitives.WriteUInt32BigEndian(output, (uint)output.Length);
            System.Text.Encoding.ASCII.GetBytes(type).CopyTo(output, 4);
            body.CopyTo(output, 8);
            return output;
        }

        static byte[] U32(uint v)
        {
            var o = new byte[4];
            BinaryPrimitives.WriteUInt32BigEndian(o, v);
            return o;
        }

        var stsz = Box("stsz", new byte[4], U32(0), U32((uint)sizes.Length), [.. sizes.SelectMany(x => U32((uint)x))]);
        var trak = Box("trak", Box("mdia", Box("hdlr", new byte[8], System.Text.Encoding.ASCII.GetBytes(handler), new byte[13]),
            Box("minf", Box("stbl", Box("stsd", new byte[4], U32(1), Box("gpmd", new byte[6], [0, 1])), Box("stsc", new byte[4], U32(1), U32(1), U32((uint)sizes.Length), U32(1)), stsz, Box("stco", new byte[4], U32(1), U32(chunk))))));
        for (long p = 0; p + 8 <= b.Length;)
        {
            long size = BinaryPrimitives.ReadUInt32BigEndian(b.AsSpan((int)p));
            if (size < 8)
                break;
            if (b.AsSpan((int)p + 4, 4).SequenceEqual("moov"u8) && p + size <= b.Length)
            {
                byte[] output = [.. b.AsSpan(0, (int)(p + size)), .. trak, .. b.AsSpan((int)(p + size))];
                BinaryPrimitives.WriteUInt32BigEndian(output.AsSpan((int)p), (uint)(size + trak.Length));
                return output;
            }

            p += size;
        }

        return b;
    }

    /// <summary>
    /// Inflates what a file declares without adding the bytes, as in the TypeScript fuzzer: MP4 sample
    /// and chunk counts, fixed sample sizes and samples per chunk, or the review's many-track shape over a
    /// large mdat; WebM element sizes (same width, near the maximum); many more frames otherwise.
    /// </summary>
    private static byte[] Amplify(FileKind kind, byte[] b, (int Start, int End) piece, int target, uint value, int field)
    {
        if (kind == FileKind.Mp4 && field == 2)
            return AmplifiedTracks(b, 4 + (target % 13), (int)Math.Min(Heavy ? 400_000u : 20_000u, Math.Max(1000u, value)));
        var output = (byte[])b.Clone();
        void Put(int at, uint v)
        {
            if (at >= 0 && at + 4 <= output.Length)
                BinaryPrimitives.WriteUInt32BigEndian(output.AsSpan(at), v);
        }

        if (kind == FileKind.Mp4)
        {
            var sites = new List<(string Type, int At)>();
            for (var i = 4; i + 4 <= output.Length; i++)
            {
                var type = System.Text.Encoding.Latin1.GetString(output, i, 4);
                if (type is "stsz" or "stz2" or "stsc" or "stco" or "co64")
                    sites.Add((type, i));
            }

            if (sites.Count == 0)
                return output;
            var (t, at) = sites[target % sites.Count];
            if (t == "stsz")
            {
                if (field == 0)
                    Put(at + 8, 1);
                Put(at + 12, value);
            }
            else if (t == "stz2")
            {
                Put(at + 12, value);
            }
            else if (t == "stsc")
            {
                Put(field == 0 ? at + 8 : at + 16, value);
            }
            else
            {
                Put(at + 8, value);
            }

            return output;
        }

        if (kind == FileKind.Webm)
        {
            var ids = new uint[] { 0x18538067, 0x1654AE6B, 0x1F43B675, 0x1549A966 };
            var sites = new List<int>();
            for (var i = 0; i + 5 <= output.Length; i++)
            {
                if (ids.Contains(BinaryPrimitives.ReadUInt32BigEndian(output.AsSpan(i))))
                    sites.Add(i + 4);
            }

            if (sites.Count == 0)
                return output;
            var at = sites[target % sites.Count];
            int lead = output[at], width = 1;
            while (width <= 8 && (lead & (0x80 >> (width - 1))) == 0)
                width++;
            if (width > 8 || at + width > output.Length)
                return output;
            output[at] = (byte)((0x80 >> (width - 1)) | (0xFF >> width));
            for (var k = 1; k < width; k++)
                output[at + k] = 0xFF;
            output[at + width - 1] = width == 1 ? (byte)(output[at] & 0xFE) : (byte)0xFE; // never all ones ("unknown")
            return output;
        }

        return Nest(kind, output, piece, 2000);
    }

    /// <summary>The review's amplification shape inside any MP4 (see StructuralSanitizerTests.Amplified).</summary>
    private static byte[] AmplifiedTracks(byte[] b, int tracks, int samples)
    {
        var extra = StructuralSanitizerTests.Amplified(tracks, samples);

        // Take the generated moov's tracks and the mdat, and graft them into this file's moov.
        long moovAt = -1, moovSize = 0;
        for (long p = 0; p + 8 <= b.Length;)
        {
            long size = BinaryPrimitives.ReadUInt32BigEndian(b.AsSpan((int)p));
            if (size < 8)
                break;
            if (b.AsSpan((int)p + 4, 4).SequenceEqual("moov"u8) && p + size <= b.Length)
            {
                moovAt = p;
                moovSize = size;
                break;
            }

            p += size;
        }

        if (moovAt < 0)
            return b;
        var ftypSize = (int)BinaryPrimitives.ReadUInt32BigEndian(extra);
        var genMoovSize = (int)BinaryPrimitives.ReadUInt32BigEndian(extra.AsSpan(ftypSize));
        var trakBytes = extra.AsSpan(ftypSize + 8, genMoovSize - 8).ToArray();
        var mdat = extra.AsSpan(ftypSize + genMoovSize).ToArray();

        // The grafted tracks' chunk offsets point into the generated file; move them to the new mdat.
        var newDataStart = b.Length + trakBytes.Length + 8;
        var oldDataStart = ftypSize + genMoovSize + 8;
        for (var i = 0; i + 16 <= trakBytes.Length; i++)
        {
            if (trakBytes.AsSpan(i, 4).SequenceEqual("stco"u8))
            {
                var at = i + 12;
                var v = BinaryPrimitives.ReadUInt32BigEndian(trakBytes.AsSpan(at));
                BinaryPrimitives.WriteUInt32BigEndian(trakBytes.AsSpan(at), (uint)(v - oldDataStart + newDataStart));
            }
        }

        byte[] output = [.. b.AsSpan(0, (int)(moovAt + moovSize)), .. trakBytes, .. b.AsSpan((int)(moovAt + moovSize)), .. mdat];
        BinaryPrimitives.WriteUInt32BigEndian(output.AsSpan((int)moovAt), (uint)(moovSize + trakBytes.Length));
        return output;
    }

    /// <summary>The properties; throws with the input in base64 on the first violation.</summary>
    private static void Check(byte[] input, bool skipDimensionLimits)
    {
        if (FileSniffer.Sniff(input) is not { } kind)
            return;
        string Fail(string why) => $"{kind}: {why}\n  input (base64): {Convert.ToBase64String(input)}";
        SanitizeOutcome outcome;
        var allocatedBefore = GC.GetAllocatedBytesForCurrentThread();
        var clock = Stopwatch.StartNew();
        try
        {
            outcome = StructuralSanitizer.Sanitize(kind, input, FeedbackLimits.Default, skipDimensionLimits);
        }
        catch (Exception ex)
        {
            Assert.Fail(Fail($"threw {ex.GetType().Name}: {ex.Message}"));
            return;
        }

        var elapsed = clock.ElapsedMilliseconds;
        var allocated = GC.GetAllocatedBytesForCurrentThread() - allocatedBefore;

        // A blow-up in the parser is deterministic; a stall of the machine (GC, other processes) is
        // not. Judge the fastest of three runs, so only the first fails the property.
        for (var retry = 0; retry < 2 && elapsed >= HangMilliseconds; retry++)
        {
            clock.Restart();
            StructuralSanitizer.Sanitize(kind, input, FeedbackLimits.Default, skipDimensionLimits);
            elapsed = Math.Min(elapsed, clock.ElapsedMilliseconds);
        }

        Assert.True(elapsed < HangMilliseconds, Fail($"took {elapsed} ms for {input.Length} bytes"));
        // Copies, chunk lists and four-character codes: proportional to the bytes actually there.
        Assert.True(allocated < (64L * input.Length) + (256 * 1024), Fail($"allocated {allocated} bytes for {input.Length}"));
        if (outcome.Bytes is not { } output)
        {
            Assert.Contains(outcome.Error, new[] { MessageKeys.FileMalformed, MessageKeys.FileNoVideo, MessageKeys.FileMetadataTrack, MessageKeys.FileDimensionsTooLarge, MessageKeys.FileTooManyFrames, MessageKeys.FileAnimationTooLarge });
            return;
        }

        Assert.True(FileSniffer.Sniff(output) == kind, Fail($"output sniffs as {FileSniffer.Sniff(output)}"));
        Assert.True(output.Length <= input.Length + GrowthBound, Fail($"grew from {input.Length} to {output.Length} bytes"));
        var again = StructuralSanitizer.Sanitize(kind, output, FeedbackLimits.Default, skipDimensionLimits);
        Assert.True(again.Bytes is not null, Fail($"sanitized output refused as {again.Error}"));
        Assert.True(again.Bytes.AsSpan().SequenceEqual(output), Fail("not idempotent"));
    }

    public static TheoryData<FileKind, bool> Kinds()
    {
        var data = new TheoryData<FileKind, bool>();
        foreach (var kind in Enum.GetValues<FileKind>())
        {
            data.Add(kind, false);
            data.Add(kind, true);
        }

        return data;
    }

    [Fact]
    public void Every_seed_satisfies_the_properties_unmutated()
    {
        foreach (var kind in Enum.GetValues<FileKind>())
        {
            foreach (var seed in SeedsOf(kind))
                Check(seed, false);
        }
    }

    [Theory]
    [MemberData(nameof(Kinds))]
    public void Mutated_files_never_break_a_property(FileKind kind, bool skipDimensionLimits)
    {
        var seeds = SeedsOf(kind);
        var random = new Random(Seed + (int)kind + (skipDimensionLimits ? 100 : 0));
        var clock = Stopwatch.StartNew();
        for (var run = 0; run < Runs && clock.Elapsed < TimeBox; run++)
            Check(Mutate(kind, seeds[random.Next(seeds.Count)], random), skipDimensionLimits);
    }

    [Fact]
    public void Huge_declared_sizes_allocate_nothing_large()
    {
        foreach (var kind in Enum.GetValues<FileKind>())
        {
            foreach (var seed in SeedsOf(kind).Take(6))
            {
                for (var at = Protected(kind, seed); at + 4 <= Math.Min(seed.Length, 400); at++)
                {
                    foreach (var value in new uint[] { 0xFFFFFFFF, 0x7FFFFFFF, 0x80000000 })
                    {
                        var big = (byte[])seed.Clone();
                        BinaryPrimitives.WriteUInt32BigEndian(big.AsSpan(at), value);
                        Check(big, false);
                        BinaryPrimitives.WriteUInt32LittleEndian(big.AsSpan(at), value);
                        Check(big, false);
                    }
                }
            }
        }
    }

    /// <summary>
    /// With EARFUL_FUZZ_DIFF set to a file the TypeScript fuzz test wrote, every mutated input must
    /// give exactly the TypeScript result. Without it, the checked-in golden files are the parity check.
    /// </summary>
    [Fact]
    public void Matches_the_TypeScript_results_recorded_in_EARFUL_FUZZ_DIFF()
    {
        var file = Environment.GetEnvironmentVariable("EARFUL_FUZZ_DIFF");
        var lines = file is null ? [] : File.ReadAllLines(file);
        var mismatches = new List<string>();
        foreach (var line in lines.Where(l => l.Length > 0))
        {
            using var json = JsonDocument.Parse(line);
            var root = json.RootElement;
            var kind = Enum.Parse<FileKind>(root.GetProperty("kind").GetString()!, ignoreCase: true);
            var input = Convert.FromBase64String(root.GetProperty("input").GetString()!);
            var outcome = StructuralSanitizer.Sanitize(kind, input, FeedbackLimits.Default);
            var expectedOutput = root.GetProperty("output").GetString();
            var expectedError = root.GetProperty("error").GetString();
            var actualOutput = outcome.Bytes is null ? null : Convert.ToBase64String(outcome.Bytes);
            if (actualOutput != expectedOutput || outcome.Error != expectedError)
                mismatches.Add($"{kind}: TS {expectedError ?? "ok"}, .NET {outcome.Error ?? "ok"}; input {root.GetProperty("input").GetString()}");
        }

        Assert.True(mismatches.Count == 0, $"{mismatches.Count} of {lines.Length} differ:\n{string.Join("\n", mismatches.Take(5))}");
    }
}
