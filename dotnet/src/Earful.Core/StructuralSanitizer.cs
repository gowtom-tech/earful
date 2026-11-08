using System.Buffers.Binary;

namespace Earful;

/// <summary>The outcome of <see cref="StructuralSanitizer.Sanitize"/>.</summary>
/// <param name="Bytes">The sanitized file, or null when it was refused.</param>
/// <param name="Error">Why it was refused (a <see cref="MessageKeys"/> value), or null.</param>
/// <param name="Width">The first declared width (canvas, frame or video track); 0 when none.</param>
/// <param name="Height">The first declared height; 0 when none.</param>
/// <param name="Frames">Animation frames (1 for a still picture or a video).</param>
public sealed record SanitizeOutcome(byte[]? Bytes, string? Error, int Width, int Height, int Frames)
{
    /// <summary>Whether the file was accepted.</summary>
    public bool IsValid => Bytes is not null;
}

/// <summary>
/// The structural sanitizer: parses each accepted format just far enough to cut anything after the
/// file's proper end, drop metadata (EXIF, GPS, XMP, comments, location boxes), and read the
/// declared dimensions before anything decodes the pixels. It never decodes. The rules are part of
/// contract v1 (docs/contract.md, "Sanitizing"); the output is byte-identical to the TypeScript
/// implementation (packages/core/src/sanitize.ts), checked against contract/sanitize.
/// </summary>
public static class StructuralSanitizer
{
    private sealed class MalformedException : Exception
    {
    }

    private sealed record Parsed(byte[] Bytes, List<(long W, long H)> Sizes, int Frames);

    private static MalformedException Fail() => new();

    private static int U16Be(byte[] b, int i) => (b[i] << 8) | b[i + 1];

    private static int U16Le(byte[] b, int i) => b[i] | (b[i + 1] << 8);

    private static int U24Le(byte[] b, int i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);

    private static uint U32Be(byte[] b, int i) => BinaryPrimitives.ReadUInt32BigEndian(b.AsSpan(i, 4));

    private static uint U32Le(byte[] b, int i) => BinaryPrimitives.ReadUInt32LittleEndian(b.AsSpan(i, 4));

    private static bool Is(byte[] b, int at, ReadOnlySpan<byte> text) => at >= 0 && at + text.Length <= b.Length && b.AsSpan(at, text.Length).SequenceEqual(text);

    private static string FourCc(byte[] b, int i) => System.Text.Encoding.Latin1.GetString(b, i, 4);

    /// <summary>
    /// Cuts trailing data, strips metadata and checks the declared dimensions of a file whose kind was
    /// already sniffed. Pure and deterministic.
    /// </summary>
    /// <param name="kind">What <see cref="FileSniffer.Sniff"/> said the bytes are.</param>
    /// <param name="bytes">The file as it arrived.</param>
    /// <param name="limits">MaxDimension, MaxPixels and MaxFrames are read from here.</param>
    /// <param name="skipDimensionLimits">Read but do not enforce the dimension and frame limits (dangerous).</param>
    public static SanitizeOutcome Sanitize(FileKind kind, byte[] bytes, FeedbackLimits limits, bool skipDimensionLimits = false)
    {
        ArgumentNullException.ThrowIfNull(bytes);
        ArgumentNullException.ThrowIfNull(limits);
        Parsed parsed;
        try
        {
            parsed = kind switch
            {
                FileKind.Png => ParsePng(bytes),
                FileKind.Jpeg => ParseJpeg(bytes),
                FileKind.Gif => ParseGif(bytes),
                FileKind.Webp => ParseWebp(bytes),
                FileKind.Mp4 => ParseMp4(bytes),
                FileKind.Webm => ParseWebm(bytes),
                _ => throw new ArgumentOutOfRangeException(nameof(kind), kind, null),
            };
        }
        catch (Exception ex) when (ex is MalformedException or IndexOutOfRangeException or ArgumentOutOfRangeException)
        {
            // Out-of-range reads mean the file ended where its own structure says it cannot.
            return new SanitizeOutcome(null, MessageKeys.FileMalformed, 0, 0, 0);
        }

        if (!skipDimensionLimits)
        {
            foreach (var (w, h) in parsed.Sizes)
            {
                if (w > limits.MaxDimension || h > limits.MaxDimension || w * h > limits.MaxPixels)
                    return new SanitizeOutcome(null, MessageKeys.FileDimensionsTooLarge, 0, 0, 0);
            }

            if (parsed.Frames > limits.MaxFrames)
                return new SanitizeOutcome(null, MessageKeys.FileTooManyFrames, 0, 0, 0);
        }

        var (width, height) = parsed.Sizes.Count > 0 ? parsed.Sizes[0] : (0, 0);
        return new SanitizeOutcome(parsed.Bytes, null, (int)Math.Min(width, int.MaxValue), (int)Math.Min(height, int.MaxValue), parsed.Frames);
    }

    private static byte[] Concat(List<ArraySegment<byte>> parts)
    {
        var out_ = new byte[parts.Sum(p => p.Count)];
        var at = 0;
        foreach (var p in parts)
        {
            p.AsSpan().CopyTo(out_.AsSpan(at));
            at += p.Count;
        }

        return out_;
    }

    private static ArraySegment<byte> Slice(byte[] b, int start, int end) => new(b, start, end - start);

    // --- PNG ----------------------------------------------------------------------------------

    private static readonly HashSet<string> PngCritical = ["IHDR", "PLTE", "IDAT", "IEND"];
    private static readonly HashSet<string> PngKeep = ["tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "cLLI", "bKGD", "pHYs", "acTL", "fcTL", "fdAT"];

    private static bool IsLetter(byte c) => c is >= 0x41 and <= 0x5A or >= 0x61 and <= 0x7A;

    private static Parsed ParsePng(byte[] b)
    {
        var parts = new List<ArraySegment<byte>> { Slice(b, 0, 8) };
        long pos = 8;
        long width = 0, height = 0;
        bool seenHeader = false, seenData = false;
        var frames = 0;
        while (true)
        {
            if (pos + 8 > b.Length)
                throw Fail();
            var p = (int)pos;
            long length = U32Be(b, p);
            if (length > 0x7FFFFFFF)
                throw Fail();
            for (var i = 4; i < 8; i++)
            {
                if (!IsLetter(b[p + i]))
                    throw Fail();
            }

            var type = FourCc(b, p + 4);
            var end = pos + 12 + length;
            if (end > b.Length)
                throw Fail();
            if (!seenHeader)
            {
                if (type != "IHDR" || length != 13)
                    throw Fail();
                width = U32Be(b, p + 8);
                height = U32Be(b, p + 12);
                if (width == 0 || height == 0)
                    throw Fail();
                seenHeader = true;
            }
            else if (type == "IHDR")
            {
                throw Fail();
            }

            var chunk = Slice(b, p, (int)end);
            if (type == "IEND")
            {
                parts.Add(chunk);
                break;
            }

            if (PngCritical.Contains(type))
            {
                if (type == "IDAT")
                    seenData = true;
                parts.Add(chunk);
            }
            else if (b[p + 4] < 0x61)
            {
                throw Fail(); // an unknown critical chunk
            }
            else if (PngKeep.Contains(type))
            {
                if (type == "fcTL")
                    frames++;
                parts.Add(chunk);
            }

            pos = end;
        }

        if (!seenData)
            throw Fail();
        return new Parsed(Concat(parts), [(width, height)], Math.Max(frames, 1));
    }

    // --- JPEG ---------------------------------------------------------------------------------

    private static bool IsStartOfFrame(int m) => m is >= 0xC0 and <= 0xCF && m != 0xC4 && m != 0xC8 && m != 0xCC;

    private static bool IsTable(int m) => m == 0xC4 || m == 0xCC || m is >= 0xDB and <= 0xDF;

    private static int ExifOrientation(byte[] b, int start, int end)
    {
        var tiff = start + 6;
        if (tiff + 8 > end)
            return 0;
        var little = b[tiff] == 0x49 && b[tiff + 1] == 0x49;
        var big = b[tiff] == 0x4D && b[tiff + 1] == 0x4D;
        if (!little && !big)
            return 0;
        int R16(int i) => little ? U16Le(b, i) : U16Be(b, i);
        long R32(int i) => little ? U32Le(b, i) : U32Be(b, i);
        if (R16(tiff + 2) != 42)
            return 0;
        var ifd = tiff + R32(tiff + 4);
        if (ifd + 2 > end || ifd < tiff)
            return 0;
        var count = R16((int)ifd);
        for (var i = 0; i < count; i++)
        {
            var entry = (int)ifd + 2 + (i * 12);
            if (entry + 12 > end)
                return 0;
            if (R16(entry) == 0x0112 && R16(entry + 2) == 3 && R32(entry + 4) == 1)
            {
                var value = R16(entry + 8);
                return value is >= 2 and <= 8 ? value : 0;
            }
        }

        return 0;
    }

    private static byte[] OrientationSegment(int orientation) =>
    [
        0xFF, 0xE1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01,
        0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, (byte)orientation, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ];

    private static Parsed ParseJpeg(byte[] b)
    {
        var parts = new List<ArraySegment<byte>>();
        var pos = 2;
        int width = 0, height = 0;
        bool seenFrame = false, seenScan = false;
        var orientation = 0;
        while (true)
        {
            if (pos + 2 > b.Length || b[pos] != 0xFF)
                throw Fail();
            int marker = b[pos + 1];
            if (marker == 0xFF)
            {
                pos++; // fill byte
                continue;
            }

            if (marker == 0xD9)
                break;
            if (marker == 0xD8)
                throw Fail();
            if (marker is >= 0xD0 and <= 0xD7 or 0x01)
            {
                parts.Add(Slice(b, pos, pos + 2));
                pos += 2;
                continue;
            }

            if (pos + 4 > b.Length)
                throw Fail();
            var length = U16Be(b, pos + 2);
            if (length < 2)
                throw Fail();
            var end = pos + 2 + length;
            if (end > b.Length)
                throw Fail();
            var payload = pos + 4;
            var segment = Slice(b, pos, end);
            if (marker == 0xE0)
            {
                parts.Add(segment);
            }
            else if (marker == 0xE1)
            {
                if (orientation == 0 && Is(b, payload, "Exif\0\0"u8) && payload + 6 <= end)
                    orientation = ExifOrientation(b, payload, end);
            }
            else if (marker == 0xE2)
            {
                if (Is(b, payload, "ICC_PROFILE\0"u8) && payload + 12 <= end)
                    parts.Add(segment);
            }
            else if (marker == 0xEE)
            {
                if (Is(b, payload, "Adobe"u8) && payload + 5 <= end)
                    parts.Add(segment);
            }
            else if (marker is >= 0xE3 and <= 0xEF or 0xFE)
            {
                // Other application segments (APP13 Photoshop/IPTC, ...) and comments: dropped.
            }
            else if (IsStartOfFrame(marker))
            {
                if (seenFrame || length < 8)
                    throw Fail();
                height = U16Be(b, payload + 1);
                width = U16Be(b, payload + 3);
                if (width == 0 || height == 0)
                    throw Fail();
                seenFrame = true;
                parts.Add(segment);
            }
            else if (IsTable(marker))
            {
                parts.Add(segment);
            }
            else if (marker == 0xDA)
            {
                if (!seenFrame)
                    throw Fail();
                seenScan = true;
                var i = end;
                while (true)
                {
                    if (i + 1 >= b.Length)
                        throw Fail();
                    if (b[i] == 0xFF)
                    {
                        int next = b[i + 1];
                        if (next == 0x00 || next is >= 0xD0 and <= 0xD7)
                        {
                            i += 2;
                            continue;
                        }

                        break;
                    }

                    i++;
                }

                parts.Add(Slice(b, pos, i));
                pos = i;
                continue;
            }
            else
            {
                throw Fail();
            }

            pos = end;
        }

        if (!seenScan)
            throw Fail();
        var output = new List<ArraySegment<byte>> { new([0xFF, 0xD8]) };
        var rest = 0;
        if (orientation != 0)
        {
            if (parts.Count > 0 && parts[0][1] == 0xE0)
            {
                output.Add(parts[0]);
                rest = 1;
            }

            output.Add(new ArraySegment<byte>(OrientationSegment(orientation)));
        }

        output.AddRange(parts.Skip(rest));
        output.Add(new ArraySegment<byte>([0xFF, 0xD9]));
        return new Parsed(Concat(output), [(width, height)], 1);
    }

    // --- GIF ----------------------------------------------------------------------------------

    private static int SubBlocksEnd(byte[] b, int at)
    {
        var p = at;
        while (true)
        {
            if (p >= b.Length)
                throw Fail();
            int n = b[p];
            p++;
            if (n == 0)
                return p;
            p += n;
            if (p > b.Length)
                throw Fail();
        }
    }

    private static Parsed ParseGif(byte[] b)
    {
        if (b.Length < 13)
            throw Fail();
        var sizes = new List<(long W, long H)> { (U16Le(b, 6), U16Le(b, 8)) };
        int packed = b[10];
        var pos = 13 + ((packed & 0x80) != 0 ? 3 * (1 << ((packed & 7) + 1)) : 0);
        if (pos > b.Length)
            throw Fail();
        var parts = new List<ArraySegment<byte>> { Slice(b, 0, pos) };
        var frames = 0;
        while (true)
        {
            if (pos >= b.Length)
                throw Fail();
            var block = b[pos];
            if (block == 0x3B)
            {
                parts.Add(Slice(b, pos, pos + 1));
                break;
            }

            if (block == 0x2C)
            {
                if (pos + 10 > b.Length)
                    throw Fail();
                sizes.Add((U16Le(b, pos + 5), U16Le(b, pos + 7)));
                int local = b[pos + 9];
                var data = pos + 10 + ((local & 0x80) != 0 ? 3 * (1 << ((local & 7) + 1)) : 0) + 1;
                if (data > b.Length)
                    throw Fail();
                var end = SubBlocksEnd(b, data);
                parts.Add(Slice(b, pos, end));
                frames++;
                pos = end;
            }
            else if (block == 0x21)
            {
                if (pos + 2 > b.Length)
                    throw Fail();
                var label = b[pos + 1];
                var end = SubBlocksEnd(b, pos + 2);
                var keep = label == 0xF9
                    || (label == 0xFF && b[pos + 2] == 11 && (Is(b, pos + 3, "NETSCAPE2.0"u8) || Is(b, pos + 3, "ANIMEXTS1.0"u8)));
                if (keep)
                    parts.Add(Slice(b, pos, end));
                pos = end;
            }
            else
            {
                throw Fail();
            }
        }

        if (frames == 0)
            throw Fail();
        return new Parsed(Concat(parts), sizes, frames);
    }

    // --- WebP ---------------------------------------------------------------------------------

    private static readonly HashSet<string> WebpExtendedKeep = ["VP8X", "ICCP", "ANIM", "ANMF", "ALPH", "VP8 ", "VP8L"];

    private static (long, long) Vp8Size(byte[] b, int at, long length)
    {
        if (length < 10 || b[at + 3] != 0x9D || b[at + 4] != 0x01 || b[at + 5] != 0x2A)
            throw Fail();
        long w = U16Le(b, at + 6) & 0x3FFF, h = U16Le(b, at + 8) & 0x3FFF;
        if (w == 0 || h == 0)
            throw Fail();
        return (w, h);
    }

    private static (long, long) Vp8lSize(byte[] b, int at, long length)
    {
        if (length < 5 || b[at] != 0x2F)
            throw Fail();
        var bits = U32Le(b, at + 1);
        return ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1);
    }

    private static Parsed ParseWebp(byte[] b)
    {
        if (b.Length < 12)
            throw Fail();
        long riff = U32Le(b, 4);
        if (riff < 4 || 8 + riff > b.Length)
            throw Fail();
        var end = (int)(8 + riff);
        var chunks = new List<(string Type, int Start, int Size)>();
        long pos = 12;
        while (pos < end)
        {
            if (pos + 8 > end)
                throw Fail();
            long size = U32Le(b, (int)pos + 4);
            var dataEnd = pos + 8 + size;
            if (dataEnd > end)
                throw Fail();
            chunks.Add((FourCc(b, (int)pos), (int)pos + 8, (int)size));
            pos = Math.Min(dataEnd + (size & 1), end);
        }

        if (chunks.Count == 0)
            throw Fail();
        var f = chunks[0];
        List<(string Type, int Start, int Size)> kept;
        var sizes = new List<(long W, long H)>();
        var frames = 1;
        var flags = -1;
        if (f.Type == "VP8 ")
        {
            sizes.Add(Vp8Size(b, f.Start, f.Size));
            kept = [f];
        }
        else if (f.Type == "VP8L")
        {
            sizes.Add(Vp8lSize(b, f.Start, f.Size));
            kept = [f];
        }
        else if (f.Type == "VP8X")
        {
            if (f.Size < 10)
                throw Fail();
            flags = b[f.Start] & ~0x0C;
            sizes.Add((U24Le(b, f.Start + 4) + 1L, U24Le(b, f.Start + 7) + 1L));
            kept = [.. chunks.Where(c => WebpExtendedKeep.Contains(c.Type))];
            int animationFrames = 0, stills = 0;
            foreach (var c in kept.Skip(1))
            {
                if (c.Type == "VP8X")
                    throw Fail();
                if (c.Type == "ANMF")
                {
                    if (c.Size < 16)
                        throw Fail();
                    sizes.Add((U24Le(b, c.Start + 6) + 1L, U24Le(b, c.Start + 9) + 1L));
                    animationFrames++;
                }
                else if (c.Type == "VP8 ")
                {
                    sizes.Add(Vp8Size(b, c.Start, c.Size));
                    stills++;
                }
                else if (c.Type == "VP8L")
                {
                    sizes.Add(Vp8lSize(b, c.Start, c.Size));
                    stills++;
                }
            }

            if (animationFrames == 0 && stills == 0)
                throw Fail();
            frames = Math.Max(animationFrames, 1);
        }
        else
        {
            throw Fail();
        }

        var output = new MemoryStream();
        output.Write(b, 0, 4);
        output.Write(new byte[4]);
        output.Write(b, 8, 4);
        Span<byte> sizeField = stackalloc byte[4];
        foreach (var c in kept)
        {
            output.Write(System.Text.Encoding.Latin1.GetBytes(c.Type));
            BinaryPrimitives.WriteUInt32LittleEndian(sizeField, (uint)c.Size);
            output.Write(sizeField);
            var data = b.AsSpan(c.Start, c.Size).ToArray();
            if (c.Type == "VP8X")
                data[0] = (byte)flags;
            output.Write(data);
            if ((c.Size & 1) != 0)
                output.WriteByte(0);
        }

        var bytes = output.ToArray();
        BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(4), (uint)(bytes.Length - 8));
        return new Parsed(bytes, sizes, frames);
    }

    // --- MP4 ----------------------------------------------------------------------------------

    private static readonly HashSet<string> Mp4Top =
        ["ftyp", "moov", "mdat", "free", "skip", "wide", "moof", "mfra", "styp", "sidx", "ssix", "prft", "pdin", "emsg", "uuid", "meta", "udta"];

    private static readonly HashSet<string> Mp4Neutralise = ["udta", "meta", "uuid", "XMP_", "©xyz"];
    private static readonly HashSet<string> Mp4Containers = ["moov", "trak", "mdia", "minf", "dinf", "stbl", "edts", "mvex", "moof", "traf", "mfra"];

    private readonly record struct Box(string Type, int Start, int Header, int End);

    private static Box? ReadBox(byte[] b, long pos, long limit)
    {
        if (pos + 8 > limit)
            return null;
        var type = FourCc(b, (int)pos + 4);
        long size = U32Be(b, (int)pos);
        var header = 8;
        if (size == 1)
        {
            if (pos + 16 > limit)
                return null;
            long high = U32Be(b, (int)pos + 8);
            long low = U32Be(b, (int)pos + 12);
            size = high > 0x1FFFFF ? long.MaxValue / 2 : (high * 0x100000000L) + low;
            header = 16;
        }
        else if (size == 0)
        {
            size = limit - pos;
        }

        if (size < header || pos + size > limit)
            return null;
        return new Box(type, (int)pos, header, (int)(pos + size));
    }

    private static void Neutralise(byte[] output, Box box, bool rename)
    {
        if (rename)
            "free"u8.CopyTo(output.AsSpan(box.Start + 4));
        output.AsSpan(box.Start + box.Header, box.End - box.Start - box.Header).Clear();
    }

    private static void WalkMp4Container(byte[] output, int start, int end, List<(long W, long H)> sizes)
    {
        var pos = start;
        while (pos < end)
        {
            var box = ReadBox(output, pos, end) ?? throw Fail();
            if (Mp4Neutralise.Contains(box.Type))
            {
                Neutralise(output, box, true);
            }
            else if (box.Type is "free" or "skip")
            {
                Neutralise(output, box, false);
            }
            else if (Mp4Containers.Contains(box.Type))
            {
                WalkMp4Container(output, box.Start + box.Header, box.End, sizes);
            }
            else if (box.Type == "tkhd")
            {
                var p = box.Start + box.Header;
                var at = p < output.Length && output[p] == 1 ? p + 88 : p + 76;
                if (at + 8 > box.End)
                    throw Fail();
                long w = U32Be(output, at) >> 16, h = U32Be(output, at + 4) >> 16;
                if (w > 0 && h > 0)
                    sizes.Add((w, h));
            }

            pos = box.End;
        }
    }

    private static Parsed ParseMp4(byte[] b)
    {
        var boxes = new List<Box>();
        var pos = 0;
        while (pos + 8 <= b.Length)
        {
            // Something that is not a known top-level box is where the file ends: cut it off.
            if (!Mp4Top.Contains(FourCc(b, pos + 4)))
                break;
            var box = ReadBox(b, pos, b.Length) ?? throw Fail();
            boxes.Add(box);
            pos = box.End;
        }

        if (boxes.Count == 0 || boxes[0].Type != "ftyp" || !boxes.Any(x => x.Type == "moov"))
            throw Fail();
        var output = b.AsSpan(0, pos).ToArray();
        var sizes = new List<(long W, long H)>();
        foreach (var box in boxes)
        {
            if (Mp4Neutralise.Contains(box.Type))
                Neutralise(output, box, true);
            else if (box.Type is "free" or "skip")
                Neutralise(output, box, false);
            else if (Mp4Containers.Contains(box.Type))
                WalkMp4Container(output, box.Start + box.Header, box.End, sizes);
        }

        return new Parsed(output, sizes, 1);
    }

    // --- WebM ---------------------------------------------------------------------------------

    private const long EbmlHeader = 0x1A45DFA3;
    private const long Segment = 0x18538067;
    private const long Cluster = 0x1F43B675;
    private const long Tracks = 0x1654AE6B;
    private const long Tags = 0x1254C367;
    private const long Attachments = 0x1941A469;
    private const long Void = 0xEC;
    private const long Crc32 = 0xBF;
    private static readonly HashSet<long> SegmentChildren = [0x114D9B74, 0x1549A966, Tracks, Cluster, 0x1C53BB6B, Attachments, 0x1043A770, Tags, Void, Crc32];
    private static readonly HashSet<long> ClusterChildren = [0xE7, 0xA7, 0xAB, 0xA3, 0xA0, 0xAF, 0x5854, Void, Crc32];

    /// <summary>An EBML element; <c>End</c> is null when its size is "unknown" (all ones).</summary>
    private readonly record struct Element(long Id, long Start, long Data, long? End);

    private static Element? ReadElement(byte[] b, long pos, long limit)
    {
        if (pos >= limit)
            return null;
        int first = b[pos];
        var idLength = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
        if (idLength == 0 || pos + idLength >= limit)
            return null;
        long id = 0;
        for (var i = 0; i < idLength; i++)
            id = (id * 256) + b[pos + i];
        var s = pos + idLength;
        int lead = b[s];
        if (lead == 0)
            return null;
        var sizeLength = 1;
        while ((lead & (0x80 >> (sizeLength - 1))) == 0)
            sizeLength++;
        if (s + sizeLength > limit)
            return null;
        long value = lead & (0xFF >> sizeLength);
        var allOnes = value == (0xFF >> sizeLength);
        for (var i = 1; i < sizeLength; i++)
        {
            var octet = b[s + i];
            value = (value * 256) + octet;
            if (octet != 0xFF)
                allOnes = false;
        }

        var data = s + sizeLength;
        return allOnes ? new Element(id, pos, data, null) : new Element(id, pos, data, data + value);
    }

    private static void Children(byte[] b, Element parent, Action<Element> visit)
    {
        var end = parent.End!.Value;
        var p = parent.Data;
        while (p < end)
        {
            var e = ReadElement(b, p, end);
            if (e is not { End: { } eEnd } element || eEnd > end)
                throw Fail();
            visit(element);
            p = eEnd;
        }
    }

    private static void WebmTrackSizes(byte[] b, Element tracks, List<(long W, long H)> sizes)
    {
        long Uint(Element e)
        {
            long v = 0;
            for (var i = e.Data; i < e.End!.Value; i++)
                v = (v * 256) + b[i];
            return v;
        }

        Children(b, tracks, entry =>
        {
            if (entry.Id != 0xAE)
                return;
            Children(b, entry, video =>
            {
                if (video.Id != 0xE0)
                    return;
                long w = 0, h = 0;
                Children(b, video, field =>
                {
                    if (field.Id == 0xB0)
                        w = Uint(field);
                    else if (field.Id == 0xBA)
                        h = Uint(field);
                });
                sizes.Add((w, h));
            });
        });
    }

    private static byte[] VoidElement(int length)
    {
        var output = new byte[length];
        output[0] = (byte)Void;
        var width = Math.Min(8, length - 1);
        long n = length - 1 - width;
        for (var i = width; i >= 1; i--)
        {
            output[i] = (byte)(n & 0xFF);
            n >>= 8;
        }

        output[1] |= (byte)(0x80 >> (width - 1));
        return output;
    }

    private static Parsed ParseWebm(byte[] b)
    {
        var h = ReadElement(b, 0, b.Length);
        if (h is not { Id: EbmlHeader, End: { } headerEnd } || headerEnd > b.Length)
            throw Fail();
        var segment = ReadElement(b, headerEnd, b.Length);
        if (segment is not { Id: Segment } seg)
            throw Fail();
        var known = seg.End is not null;
        if (known && seg.End!.Value > b.Length)
            throw Fail();
        var limit = known ? seg.End!.Value : b.Length;
        var sizes = new List<(long W, long H)>();
        var voided = new List<Element>();
        var pos = seg.Data;
        var cut = limit;
        var stopped = false;
        while (pos < limit && !stopped)
        {
            var element = ReadElement(b, pos, limit);
            if (element is not { } e || !SegmentChildren.Contains(e.Id))
            {
                if (known)
                    throw Fail();
                cut = pos;
                break;
            }

            if (e.End is null)
            {
                // Only a Cluster may have an unknown size: it ends at the first element that is not its child.
                if (e.Id != Cluster)
                    throw Fail();
                var q = e.Data;
                while (q < limit)
                {
                    var child = ReadElement(b, q, limit);
                    if (child is not { } c)
                    {
                        pos = q;
                        if (known)
                            throw Fail();
                        cut = pos;
                        stopped = true;
                        break;
                    }

                    if (!ClusterChildren.Contains(c.Id))
                        break;
                    if (c.End is not { } childEnd || childEnd > limit)
                        throw Fail();
                    q = childEnd;
                }

                if (!stopped)
                    pos = q;
                continue;
            }

            if (e.End.Value > limit)
                throw Fail();
            if (e.Id is Tags or Attachments)
                voided.Add(e);
            if (e.Id == Tracks)
                WebmTrackSizes(b, e, sizes);
            pos = e.End.Value;
        }

        if (pos >= limit)
            cut = limit;
        var output = b.AsSpan(0, (int)cut).ToArray();
        foreach (var e in voided)
            VoidElement((int)(e.End!.Value - e.Start)).CopyTo(output, (int)e.Start);
        return new Parsed(output, [.. sizes.Where(s => s.W > 0 && s.H > 0)], 1);
    }
}
