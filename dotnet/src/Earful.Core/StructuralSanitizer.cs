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

    /// <summary>A video file without a video track; turned into file.noVideo.</summary>
    private sealed class NoVideoException : Exception
    {
    }

    private sealed record Parsed(byte[] Bytes, Sizes Sizes, int Frames, bool MetadataTrack = false);

    /// <summary>
    /// The picture and frame sizes a file declares, summed up as they are read: the first (the canvas,
    /// reported as the file's size), the longest side and the largest area. That is all the limits
    /// need, and it costs nothing per frame.
    /// </summary>
    private sealed class Sizes
    {
        public (long W, long H)? First { get; private set; }

        public long MaxSide { get; private set; }

        public long MaxArea { get; private set; }

        public void Add(long w, long h)
        {
            First ??= (w, h);
            MaxSide = Math.Max(MaxSide, Math.Max(w, h));
            // Saturates instead of wrapping: two 32-bit sides can multiply past long.MaxValue.
            var area = w > 0 && h > long.MaxValue / w ? long.MaxValue : w * h;
            MaxArea = Math.Max(MaxArea, area);
        }

        public void Add((long W, long H) size) => Add(size.W, size.H);
    }

    /// <summary>
    /// The parts of an output file. A part over the input that starts where the previous one ends is
    /// merged into it, so a file of a million tiny kept parts is a few segments, not a million.
    /// Literal parts (new arrays) never merge.
    /// </summary>
    private sealed class Parts
    {
        public List<ArraySegment<byte>> Items { get; } = [];

        public void Add(ArraySegment<byte> part)
        {
            if (part.Count == 0)
                return;
            if (Items.Count > 0)
            {
                var last = Items[^1];
                if (ReferenceEquals(last.Array, part.Array) && last.Offset + last.Count == part.Offset)
                {
                    Items[^1] = new ArraySegment<byte>(last.Array!, last.Offset, last.Count + part.Count);
                    return;
                }
            }

            Items.Add(part);
        }
    }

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
    /// <param name="allowMetadataTracks">Accept MP4s with timed-metadata tracks (GPS, sensors; dangerous).</param>
    public static SanitizeOutcome Sanitize(FileKind kind, byte[] bytes, FeedbackLimits limits, bool skipDimensionLimits = false, bool allowMetadataTracks = false)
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
                FileKind.Mp4 => ParseMp4(bytes, allowMetadataTracks, limits.MaxVideoSamples),
                FileKind.Webm => ParseWebm(bytes),
                _ => throw new ArgumentOutOfRangeException(nameof(kind), kind, null),
            };
        }
        catch (MalformedException)
        {
            // Every read is bounds-checked first; the fuzz tests hold the parsers to that.
            return new SanitizeOutcome(null, MessageKeys.FileMalformed, 0, 0, 0);
        }
        catch (NoVideoException)
        {
            return new SanitizeOutcome(null, MessageKeys.FileNoVideo, 0, 0, 0);
        }

        if (parsed.MetadataTrack && !allowMetadataTracks)
            return new SanitizeOutcome(null, MessageKeys.FileMetadataTrack, 0, 0, 0);
        if (!skipDimensionLimits)
        {
            // Any declared size over a limit: the longest side and the largest area say it.
            if (parsed.Sizes.MaxSide > limits.MaxDimension || parsed.Sizes.MaxArea > limits.MaxPixels)
                return new SanitizeOutcome(null, MessageKeys.FileDimensionsTooLarge, 0, 0, 0);

            if (parsed.Frames > limits.MaxFrames)
                return new SanitizeOutcome(null, MessageKeys.FileTooManyFrames, 0, 0, 0);

            // Every frame is decoded at the canvas size: bound the total before anything decodes.
            var (canvasWidth, canvasHeight) = parsed.Sizes.First ?? (0, 0);
            if (parsed.Frames > 1 && (double)parsed.Frames * canvasWidth * canvasHeight > limits.MaxAnimationPixels)
                return new SanitizeOutcome(null, MessageKeys.FileAnimationTooLarge, 0, 0, 0);
        }

        var (width, height) = parsed.Sizes.First ?? (0, 0);
        return new SanitizeOutcome(parsed.Bytes, null, (int)Math.Min(width, int.MaxValue), (int)Math.Min(height, int.MaxValue), parsed.Frames);
    }

    private static byte[] Concat(Parts parts) => Concat(parts.Items);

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

    /// <summary>Chunks whose length the PNG specification fixes.</summary>
    private static readonly Dictionary<string, long> PngFixedLength = new(StringComparer.Ordinal)
    {
        ["cHRM"] = 32,
        ["gAMA"] = 4,
        ["sRGB"] = 1,
        ["cICP"] = 4,
        ["mDCV"] = 24,
        ["cLLI"] = 8,
        ["pHYs"] = 9,
        ["acTL"] = 8,
        ["fcTL"] = 26,
    };

    private static readonly byte[] PngIend = [0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82];

    /// <summary>
    /// Whether a kept ancillary chunk has exactly the length the specification gives it, so that
    /// nothing else (a ZIP, a script) can ride inside it. Chunks that fail are dropped.
    /// </summary>
    private static bool PngChunkFits(byte[] b, string type, int data, long length, int colorType)
    {
        if (PngFixedLength.TryGetValue(type, out var fixedLength))
            return length == fixedLength;
        switch (type)
        {
            case "sBIT":
                return length == colorType switch { 0 => 1, 2 => 3, 3 => 3, 4 => 2, 6 => 4, _ => -1 };
            case "bKGD":
                return length == colorType switch { 0 or 4 => 2, 2 or 6 => 6, 3 => 1, _ => -1 };
            case "tRNS":
                return colorType switch { 0 => length == 2, 2 => length == 6, 3 => length is >= 1 and <= 256, _ => false };
            case "iCCP":
                {
                    // A 1-79 byte name, a NUL, compression method 0, then the compressed profile.
                    var nul = -1;
                    for (var i = 0; i < Math.Min(length, 80); i++)
                    {
                        if (b[data + i] == 0)
                        {
                            nul = i;
                            break;
                        }
                    }

                    return nul >= 1 && nul + 2 < length && b[data + nul + 1] == 0;
                }

            case "fdAT":
                return length >= 4;
            default:
                return false;
        }
    }

    private static bool IsLetter(byte c) => c is >= 0x41 and <= 0x5A or >= 0x61 and <= 0x7A;

    /// <summary>
    /// Whether a PLTE is kept: an indexed picture's palette, of whole RGB entries it can use, is; a
    /// truecolor picture's (only a suggestion, and room for a payload) is dropped; a grayscale picture
    /// may not have one.
    /// </summary>
    private static bool KeepPalette(byte colorType, byte bitDepth, long length)
    {
        if (colorType is 2 or 6) return false;
        if (colorType is not 3 || length % 3 != 0 || length / 3 > Math.Min(256, 1L << bitDepth)) throw Fail();
        return true;
    }

    private static Parsed ParsePng(byte[] b)
    {
        var parts = new Parts();
        parts.Add(Slice(b, 0, 8));
        long pos = 8;
        long width = 0, height = 0;
        bool seenHeader = false, seenData = false;
        var frames = 0;
        var colorType = 0;
        byte bitDepth = 0;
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
                colorType = b[p + 17];
                bitDepth = b[p + 16];
                seenHeader = true;
            }
            else if (type == "IHDR")
            {
                throw Fail();
            }

            var chunk = Slice(b, p, (int)end);
            if (type == "IEND")
            {
                parts.Add(PngIend); // always empty: nothing may follow the picture, not even inside IEND
                break;
            }

            if (type == "PLTE")
            {
                if (KeepPalette((byte)colorType, bitDepth, length))
                    parts.Add(chunk);
            }
            else if (PngCritical.Contains(type))
            {
                if (type == "IDAT")
                    seenData = true;
                parts.Add(chunk);
            }
            else if (b[p + 4] < 0x61)
            {
                throw Fail(); // an unknown critical chunk
            }
            else if (PngKeep.Contains(type) && PngChunkFits(b, type, p + 8, length, colorType))
            {
                if (type == "fcTL")
                {
                    // An animation frame must lie inside the canvas.
                    long fw = U32Be(b, p + 12), fh = U32Be(b, p + 16), fx = U32Be(b, p + 20), fy = U32Be(b, p + 24);
                    if (fw == 0 || fh == 0 || fx + fw > width || fy + fh > height)
                        throw Fail();
                    frames++;
                }

                parts.Add(chunk);
            }

            pos = end;
        }

        if (!seenData)
            throw Fail();
        var sizes = new Sizes();
        sizes.Add(width, height);
        return new Parsed(Concat(parts), sizes, Math.Max(frames, 1));
    }

    // --- JPEG ---------------------------------------------------------------------------------

    /// <summary>The most scans (SOS segments) a JPEG may have.</summary>
    private const int MaxJpegScans = 100;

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
        var parts = new Parts();
        var pos = 2;
        int width = 0, height = 0;
        bool seenFrame = false, seenScan = false;
        var scans = 0;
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
                // Only a real JFIF header, rewritten without its thumbnail (an uncropped copy of the picture).
                if (Is(b, payload, "JFIF\0"u8) && length >= 16)
                    parts.Add(new ArraySegment<byte>([0xFF, 0xE0, 0x00, 0x10, .. b.AsSpan(payload, 12), 0, 0]));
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
                if (Is(b, payload, "Adobe"u8) && length == 14)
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

                // Each progressive scan costs a decoder a pass over the picture (libjpeg-turbo's CPU limit).
                if (++scans > MaxJpegScans)
                    throw Fail();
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
            if (parts.Items.Count > 0 && parts.Items[0][1] == 0xE0)
            {
                output.Add(parts.Items[0]);
                rest = 1;
            }

            output.Add(new ArraySegment<byte>(OrientationSegment(orientation)));
        }

        output.AddRange(parts.Items.Skip(rest));
        output.Add(new ArraySegment<byte>([0xFF, 0xD9]));
        var sizes = new Sizes();
        sizes.Add(width, height);
        return new Parsed(Concat(output), sizes, 1);
    }

    // --- GIF ----------------------------------------------------------------------------------

    /// <summary>
    /// The GIF extension at `at`: where it ends and what of it is kept. A graphic control extension is
    /// one 4-byte block, rewritten as just that and held back until an image follows (`control`);
    /// the looping extension keeps its one 3-byte block; everything else (comments, XMP, sub-blocks
    /// after those blocks, where a payload can hide) is dropped.
    /// </summary>
    private static (int End, byte[]? Control, byte[]? Kept) GifExtension(byte[] b, int at)
    {
        var end = SubBlocksEnd(b, at + 2);
        var label = b[at + 1];
        if (label == 0xF9)
        {
            if (b[at + 2] != 4) throw Fail();
            var control = new byte[8];
            control[0] = 0x21; control[1] = 0xF9; control[2] = 4;
            b.AsSpan(at + 3, 4).CopyTo(control.AsSpan(3, 4));
            control[7] = 0;
            return (end, control, null);
        }

        var looping = label == 0xFF && b[at + 2] == 11 && (Is(b, at + 3, "NETSCAPE2.0"u8) || Is(b, at + 3, "ANIMEXTS1.0"u8));
        if (looping && b[at + 14] == 3)
        {
            var kept = new byte[19];
            b.AsSpan(at, 18).CopyTo(kept);
            kept[18] = 0; // sub-block terminator
            return (end, null, kept);
        }

        return (end, null, null);
    }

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
        int canvasWidth = U16Le(b, 6), canvasHeight = U16Le(b, 8);
        var sizes = new Sizes();
        sizes.Add(canvasWidth, canvasHeight);
        int packed = b[10];
        var pos = 13 + ((packed & 0x80) != 0 ? 3 * (1 << ((packed & 7) + 1)) : 0);
        if (pos > b.Length)
            throw Fail();
        var parts = new Parts();
        parts.Add(Slice(b, 0, pos));
        var frames = 0;
        // Buffered GCE bytes waiting for an image descriptor to attach to; null = nothing pending.
        byte[]? pendingGce = null;
        while (true)
        {
            if (pos >= b.Length)
                throw Fail();
            var block = b[pos];
            if (block == 0x3B)
            {
                // Trailer: drop any trailing GCE that no image follows.
                parts.Add(Slice(b, pos, pos + 1));
                break;
            }

            if (block == 0x2C)
            {
                // An image descriptor: flush the pending GCE (if any) immediately before the image.
                if (pendingGce is not null)
                {
                    parts.Add(new ArraySegment<byte>(pendingGce));
                    pendingGce = null;
                }
                if (pos + 10 > b.Length)
                    throw Fail();
                int fw = U16Le(b, pos + 5), fh = U16Le(b, pos + 7);

                // A frame must lie inside the logical screen.
                if (U16Le(b, pos + 1) + fw > canvasWidth || U16Le(b, pos + 3) + fh > canvasHeight)
                    throw Fail();
                sizes.Add(fw, fh);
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
                var extension = GifExtension(b, pos);
                if (extension.Control is not null)
                    pendingGce = extension.Control; // written just before the next image, dropped if none follows
                else if (extension.Kept is not null)
                    parts.Add(new ArraySegment<byte>(extension.Kept));
                pos = extension.End;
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

    private const uint Vp8 = 0x56503820; // "VP8 "
    private const uint Vp8L = 0x5650384C;
    private const uint Vp8X = 0x56503858;
    private const uint Anmf = 0x414E4D46;
    private const uint Alph = 0x414C5048;
    private static readonly HashSet<uint> WebpExtendedKeep = [Vp8X, 0x49434350 /* ICCP */, 0x414E494D /* ANIM */, Anmf, Alph, Vp8, Vp8L];

    /// <summary>A RIFF chunk's bytes with its pad byte, so the next chunk starts on an even offset.</summary>
    private static ArraySegment<byte> Padded(ArraySegment<byte> whole)
    {
        if (whole.Count % 2 == 0) return whole;
        var pad = new byte[whole.Count + 1];
        whole.AsSpan().CopyTo(pad);
        pad[whole.Count] = 0;
        return new ArraySegment<byte>(pad);
    }

    /// <summary>
    /// An animation frame rebuilt from its 16-byte header, an optional ALPH and its VP8 or VP8L:
    /// any other chunk inside it (EXIF with GPS, XMP, unknown) is dropped.
    /// Returns the whole ANMF chunk (header + size + data).
    /// </summary>
    private static byte[] WebpFrame(byte[] b, int start, int size)
    {
        if (size < 16) throw Fail();
        var end = start + size;
        var parts = new List<ArraySegment<byte>>();
        parts.Add(Slice(b, start, start + 16));

        // Parse the first chunk inside the frame.
        if (start + 24 > end) throw Fail();
        var chunkType = U32Be(b, start + 16);
        var chunkSize = U32Le(b, start + 20);
        long chunkDataEnd = start + 24L + chunkSize;
        if (chunkDataEnd > end) throw Fail();
        var chunkWhole = Slice(b, start + 16, (int)chunkDataEnd);

        if (chunkType == Alph)
        {
            parts.Add(Padded(chunkWhole));
            // Parse the next chunk (should be VP8 or VP8L).
            long nextStart = chunkDataEnd + (chunkSize & 1);
            if (nextStart + 8 > end) throw Fail();
            chunkSize = U32Le(b, (int)nextStart + 4);
            chunkDataEnd = nextStart + 8 + chunkSize;
            if (chunkDataEnd > end) throw Fail();
            chunkType = U32Be(b, (int)nextStart);
            chunkWhole = Slice(b, (int)nextStart, (int)chunkDataEnd);
        }

        if (chunkType != Vp8 && chunkType != Vp8L) throw Fail();
        parts.Add(Padded(chunkWhole));

        var length = parts.Sum(p => p.Count);
        if (length < 0 || 8L + length > int.MaxValue)
            throw Fail();
        var frame = new byte[8 + length];
        new byte[] { (byte)'A', (byte)'N', (byte)'M', (byte)'F' }.CopyTo(frame, 0);
        var sizeBytes = BitConverter.GetBytes((uint)length);
        if (!BitConverter.IsLittleEndian) Array.Reverse(sizeBytes);
        sizeBytes.CopyTo(frame, 4);

        var at = 8;
        foreach (var part in parts)
        {
            part.Array!.AsSpan(part.Offset, part.Count).CopyTo(frame.AsSpan(at));
            at += part.Count;
        }
        return frame;
    }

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
        // (fourcc, data start, size) per chunk, as structs: no string or array per chunk.
        var chunks = new List<(uint Type, int Start, int Size)>();
        long pos = 12;
        while (pos < end)
        {
            if (pos + 8 > end)
                throw Fail();
            long size = U32Le(b, (int)pos + 4);
            var dataEnd = pos + 8 + size;
            if (dataEnd > end)
                throw Fail();
            chunks.Add((U32Be(b, (int)pos), (int)pos + 8, (int)size));
            pos = Math.Min(dataEnd + (size & 1), end);
        }

        if (chunks.Count == 0)
            throw Fail();
        var f = chunks[0];
        Func<int, bool> keep;
        var sizes = new Sizes();
        var frames = 1;
        var flags = -1;
        if (f.Type == Vp8)
        {
            sizes.Add(Vp8Size(b, f.Start, f.Size));
            keep = i => i == 0;
        }
        else if (f.Type == Vp8L)
        {
            sizes.Add(Vp8lSize(b, f.Start, f.Size));
            keep = i => i == 0;
        }
        else if (f.Type == Vp8X)
        {
            if (f.Size < 10)
                throw Fail();
            flags = b[f.Start] & ~0x0C;
            long canvasWidth = U24Le(b, f.Start + 4) + 1L, canvasHeight = U24Le(b, f.Start + 7) + 1L;
            sizes.Add(canvasWidth, canvasHeight);
            keep = i => WebpExtendedKeep.Contains(chunks[i].Type);
            int animationFrames = 0, stills = 0;
            for (var i = 1; i < chunks.Count; i++)
            {
                var c = chunks[i];
                if (c.Type == Vp8X)
                    throw Fail();
                if (c.Type == Anmf)
                {
                    if (c.Size < 16)
                        throw Fail();
                    long fw = U24Le(b, c.Start + 6) + 1L, fh = U24Le(b, c.Start + 9) + 1L;

                    // A frame (offsets in units of 2 pixels) must lie inside the canvas.
                    if ((U24Le(b, c.Start) * 2L) + fw > canvasWidth || (U24Le(b, c.Start + 3) * 2L) + fh > canvasHeight)
                        throw Fail();
                    sizes.Add(fw, fh);
                    animationFrames++;
                }
                else if (c.Type == Vp8)
                {
                    sizes.Add(Vp8Size(b, c.Start, c.Size));
                    stills++;
                }
                else if (c.Type == Vp8L)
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

        // RIFF, a size written below, WEBP, then the kept chunks as they are (VP8X with new flags, a
        // pad byte of 0 after odd-sized data).
        var parts = new Parts();
        parts.Add(Slice(b, 0, 4));
        parts.Add(new ArraySegment<byte>(new byte[4]));
        parts.Add(Slice(b, 8, 12));
        for (var i = 0; i < chunks.Count; i++)
        {
            if (!keep(i))
                continue;
            var (type, start, size) = chunks[i];
            if (type == Vp8X)
            {
                parts.Add(Slice(b, start - 8, start));
                parts.Add(new ArraySegment<byte>([(byte)flags]));
                parts.Add(Slice(b, start + 1, start + size));
            }
            else if (type == Anmf)
            {
                parts.Add(new ArraySegment<byte>(WebpFrame(b, start, size)));
            }
            else
            {
                parts.Add(Slice(b, start - 8, start + size));
            }

            if (type != Anmf && (size & 1) != 0)
                parts.Add(new ArraySegment<byte>(new byte[1]));
        }

        var bytes = Concat(parts);
        BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(4), (uint)(bytes.Length - 8));
        return new Parsed(bytes, sizes, frames);
    }

    // --- MP4 ----------------------------------------------------------------------------------

    private static readonly HashSet<string> Mp4Top =
        ["ftyp", "moov", "mdat", "free", "skip", "wide", "moof", "mfra", "styp", "sidx", "ssix", "prft", "pdin", "emsg", "uuid", "meta", "udta"];

    private static readonly HashSet<string> Mp4Neutralise = ["udta", "meta", "uuid", "XMP_", "©xyz", "wide", "emsg", "pdin", "sidx"];
    private static readonly HashSet<string> Mp4Containers = ["moov", "trak", "mdia", "minf", "dinf", "stbl", "edts", "mvex", "moof", "traf", "mfra"];

    /// <summary>Containers nested deeper than this below the top level are refused (moov's children are level 1).</summary>
    private const int MaxMp4Depth = 16;

    /// <summary>Track handlers and sample entries that carry timed metadata: GoPro GPMF, Android camm, QuickTime mebx...</summary>
    private static readonly HashSet<string> Mp4MetadataHandlers = ["meta", "camm"];

    private static readonly HashSet<string> Mp4MetadataEntries = ["gpmd", "camm", "mebx", "mett", "metx", "urim"];

    private readonly record struct Box(string Type, int Start, int Header, int End);

    private sealed class Track
    {
        /// <summary>From the hdlr directly under mdia (QuickTime puts a second, dhlr, hdlr under minf).</summary>
        public string Handler { get; set; } = "";

        public (long W, long H)? Tkhd { get; set; }

        public List<(string Type, long W, long H)> Entries { get; } = [];

        /// <summary>Sample sizes: stsz (constant or listed, Field 32) or stz2 (packed fields of 4, 8 or 16 bits).</summary>
        public (long Count, long Constant, int At, int Field)? SampleSizes { get; set; }

        /// <summary>stsc: entry count and where its 12-byte entries start.</summary>
        public (long Count, int At)? Stsc { get; set; }

        /// <summary>This track's chunk offsets, from stco or co64.</summary>
        public List<long> Chunks { get; } = [];
    }

    private sealed class Mp4State
    {
        public List<Track> Tracks { get; } = [];

        /// <summary>Every chunk offset from stco and co64.</summary>
        public List<long> Offsets { get; } = [];

        /// <summary>Samples and chunks the tables declare, all tracks together, against MaxVideoSamples.</summary>
        public long Samples { get; set; }

        public long Chunks { get; set; }

        public long MaxSamples { get; init; }
    }

    /// <summary>Sample entries that are pictures: their width and height are checked on every track.</summary>
    private static readonly HashSet<string> Mp4VisualEntries =
    [
        "avc1", "avc2", "avc3", "avc4", "hvc1", "hev1", "dvh1", "dvhe", "dva1", "dvav", "vvc1", "vvi1", "evc1", "av01", "vp08", "vp09",
        "mp4v", "s263", "h263", "encv", "jpeg", "mjpa", "mjpb", "mjp2", "png ", "apch", "apcn", "apcs", "apco", "ap4h", "ap4x",
        "raw ", "2vuy", "yuv2", "cvid", "SVQ3", "dvc ", "dvcp", "vc-1", "avs3",
    ];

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

    /// <summary>Reads a full box's entry count and checks that that many entries of <paramref name="width"/> bytes fit.</summary>
    private static (int First, long Count) FullBoxEntries(byte[] output, Box box, int width)
    {
        var p = box.Start + box.Header;
        if (p + 8 > box.End)
            throw Fail();
        long count = U32Be(output, p + 4);
        if (count * width > box.End - p - 8)
            throw Fail();
        return (p + 8, count);
    }

    private static void WalkMp4Container(byte[] output, int start, int end, int level, Mp4State state, Track? track, string parent)
    {
        if (level > MaxMp4Depth)
            throw Fail();
        var pos = start;
        while (pos < end)
        {
            var box = ReadBox(output, pos, end) ?? throw Fail();
            var p = box.Start + box.Header;
            if (Mp4Neutralise.Contains(box.Type))
            {
                Neutralise(output, box, true);
            }
            else if (box.Type is "free" or "skip")
            {
                Neutralise(output, box, false);
            }
            else if (box.Type == "trak")
            {
                var t = new Track();
                state.Tracks.Add(t);
                WalkMp4Container(output, p, box.End, level + 1, state, t, box.Type);
            }
            else if (Mp4Containers.Contains(box.Type))
            {
                WalkMp4Container(output, p, box.End, level + 1, state, track, box.Type);
            }
            else if (box.Type == "tkhd" && track is not null)
            {
                if (p + 1 > box.End)
                    throw Fail();
                var at = output[p] == 1 ? p + 88 : p + 76;
                if (at + 8 > box.End)
                    throw Fail();
                track.Tkhd = (U32Be(output, at) >> 16, U32Be(output, at + 4) >> 16);
            }
            else if (box.Type == "hdlr" && track is not null && parent == "mdia")
            {
                if (p + 12 > box.End)
                    throw Fail();
                track.Handler = FourCc(output, p + 8);
            }
            else if (box.Type == "stsd" && track is not null)
            {
                var (first, count) = FullBoxEntries(output, box, 8);
                var q = first;
                for (long i = 0; i < count; i++)
                {
                    var entry = ReadBox(output, q, box.End) ?? throw Fail();

                    // VisualSampleEntry: width and height at offset 24 of the payload (0 when too short to say).
                    var visual = entry.End - entry.Start >= entry.Header + 28;
                    track.Entries.Add((entry.Type,
                        visual ? U16Be(output, entry.Start + entry.Header + 24) : 0,
                        visual ? U16Be(output, entry.Start + entry.Header + 26) : 0));
                    q = entry.End;
                }
            }
            else if (box.Type == "stsz" && track is not null)
            {
                if (p + 12 > box.End)
                    throw Fail();
                long constant = U32Be(output, p + 4), count = U32Be(output, p + 8);
                if (constant == 0 && count * 4 > box.End - p - 12)
                    throw Fail();
                state.Samples += count;
                if (state.Samples > state.MaxSamples)
                    throw Fail();
                track.SampleSizes = (count, constant, p + 12, 32);
            }
            else if (box.Type == "stz2" && track is not null)
            {
                if (p + 12 > box.End)
                    throw Fail();
                int field = output[p + 7];
                long count = U32Be(output, p + 8);
                if (field is not (4 or 8 or 16) || ((count * field) + 7) / 8 > box.End - p - 12)
                    throw Fail();
                state.Samples += count;
                if (state.Samples > state.MaxSamples)
                    throw Fail();
                track.SampleSizes = (count, 0, p + 12, field);
            }
            else if (box.Type == "stsc" && track is not null)
            {
                var (first, count) = FullBoxEntries(output, box, 12);
                track.Stsc = (count, first);
            }
            else if (box.Type == "stco")
            {
                var (first, count) = FullBoxEntries(output, box, 4);
                state.Chunks += count;
                if (state.Chunks > state.MaxSamples)
                    throw Fail();
                for (long i = 0; i < count; i++)
                {
                    long offset = U32Be(output, first + (int)(i * 4));
                    state.Offsets.Add(offset);
                    track?.Chunks.Add(offset);
                }
            }
            else if (box.Type == "co64")
            {
                var (first, count) = FullBoxEntries(output, box, 8);
                state.Chunks += count;
                if (state.Chunks > state.MaxSamples)
                    throw Fail();
                for (long i = 0; i < count; i++)
                {
                    long high = U32Be(output, first + (int)(i * 8));
                    var offset = high > 0x1FFFFF ? 9007199254740991L : (high * 0x100000000L) + U32Be(output, first + (int)(i * 8) + 4);
                    state.Offsets.Add(offset);
                    track?.Chunks.Add(offset);
                }
            }

            pos = box.End;
        }
    }

    /// <summary>
    /// Where a track's samples lie, one run per chunk (a chunk's samples are contiguous): its offset and
    /// the sum of its samples' sizes, which is one multiplication for fixed-size samples. Null when the
    /// tables do not agree, or declare more sample bytes than the kept mdats hold. Work and memory grow
    /// with the chunks the file contains, never with the samples it declares.
    /// </summary>
    private static List<(long Start, long End)>? TrackRuns(byte[] output, Track t, long mdatBytes)
    {
        if (t.SampleSizes is not { } sizes || sizes.Count == 0)
            return [];
        if (t.Stsc is not { Count: > 0 } stsc || t.Chunks.Count == 0)
            return null;
        long SizeOf(long i) => sizes.Field switch
        {
            32 => U32Be(output, sizes.At + (int)(i * 4)),
            16 => U16Be(output, sizes.At + (int)(i * 2)),
            8 => output[sizes.At + (int)i],
            _ => i % 2 == 0 ? output[sizes.At + (int)(i >> 1)] >> 4 : output[sizes.At + (int)(i >> 1)] & 0x0F,
        };
        var runs = new List<(long Start, long End)>();
        long sample = 0, total = 0;
        for (var e = 0; e < stsc.Count; e++)
        {
            long firstChunk = U32Be(output, stsc.At + (e * 12));
            long perChunk = U32Be(output, stsc.At + (e * 12) + 4);
            long nextFirst = e + 1 < stsc.Count ? U32Be(output, stsc.At + ((e + 1) * 12)) : t.Chunks.Count + 1;
            if (firstChunk < 1 || nextFirst <= firstChunk || firstChunk > t.Chunks.Count)
                return null;
            for (var c = firstChunk; c < nextFirst && c <= t.Chunks.Count; c++)
            {
                if (perChunk > sizes.Count - sample)
                    return null;
                long length = 0, end;
                try
                {
                    // Checked: with MaxVideoSamples raised, size x count can pass long.MaxValue, and a
                    // wrapped (negative) length would slip past the bounds checks below.
                    checked
                    {
                        if (sizes.Field == 32 && sizes.Constant != 0)
                        {
                            length = sizes.Constant * perChunk;
                        }
                        else
                        {
                            for (long k = 0; k < perChunk; k++)
                                length += SizeOf(sample + k);
                        }

                        total += length;
                        end = t.Chunks[(int)(c - 1)] + length;
                    }
                }
                catch (OverflowException)
                {
                    return null; // more bytes than any mdat holds: the samples cannot be placed
                }

                sample += perChunk;
                if (total > mdatBytes)
                    return null;
                runs.Add((t.Chunks[(int)(c - 1)], end));
            }
        }

        return sample == sizes.Count ? runs : null;
    }

    /// <summary>The index of the last run (sorted by start) starting at or before <paramref name="at"/>, or -1.</summary>
    private static int LastStartingAtOrBefore(List<(long Start, long End)> runs, long at)
    {
        int lo = 0, hi = runs.Count;
        while (lo < hi)
        {
            var mid = (lo + hi) >>> 1;
            if (runs[mid].Start <= at)
                lo = mid + 1;
            else
                hi = mid;
        }

        return lo - 1;
    }

    /// <summary>
    /// Zeroes the samples of timed-metadata tracks in place. Returns false, changing nothing, unless
    /// every video, audio and metadata run lies inside a kept mdat, no track declares more bytes than
    /// the mdats hold, and no metadata run overlaps a video or audio run.
    /// </summary>
    private static bool ZeroMetadataSamples(byte[] output, List<Box> boxes, bool[] kept, List<Track> tracks, List<Track> metadata)
    {
        if (boxes.Any(x => x.Type == "moof"))
            return false; // samples in fragments are not located
        var regions = boxes.Where((x, i) => x.Type == "mdat" && kept[i]).Select(x => ((long)x.Start + x.Header, (long)x.End)).ToList();
        var mdatBytes = regions.Sum(r => r.Item2 - r.Item1);
        bool Inside((long Start, long End) run)
        {
            var i = LastStartingAtOrBefore(regions, run.Start);
            return i >= 0 && run.End <= regions[i].Item2;
        }

        var media = new List<(long Start, long End)>();
        foreach (var t in tracks)
        {
            if (t.Handler is not ("vide" or "soun"))
                continue;
            if (TrackRuns(output, t, mdatBytes) is not { } runs)
                return false;
            foreach (var r in runs)
            {
                if (r.End <= r.Start)
                    continue;
                if (!Inside(r))
                    return false;
                media.Add(r);
            }
        }

        // Merge the media runs, so one binary search answers whether a range touches any of them.
        media.Sort((x, y) => x.Start.CompareTo(y.Start));
        var merged = new List<(long Start, long End)>();
        foreach (var (s, e) in media)
        {
            if (merged.Count > 0 && s <= merged[^1].End)
                merged[^1] = (merged[^1].Start, Math.Max(merged[^1].End, e));
            else
                merged.Add((s, e));
        }

        var toZero = new List<(long Start, long End)>();
        foreach (var t in metadata)
        {
            if (TrackRuns(output, t, mdatBytes) is not { } runs)
                return false;
            foreach (var r in runs)
            {
                if (r.End <= r.Start)
                    continue;
                if (!Inside(r))
                    return false;
                var before = LastStartingAtOrBefore(merged, r.End - 1);
                if (before >= 0 && merged[before].End > r.Start)
                    return false;
                toZero.Add(r);
            }
        }

        foreach (var (s, e) in toZero)
            output.AsSpan((int)s, (int)(e - s)).Clear();
        return true;
    }

    private static Parsed ParseMp4(byte[] b, bool allowMetadataTracks, long maxSamples)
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
        var state = new Mp4State { MaxSamples = maxSamples };
        foreach (var box in boxes)
        {
            if (Mp4Neutralise.Contains(box.Type))
                Neutralise(output, box, true);
            else if (box.Type is "free" or "skip")
                Neutralise(output, box, false);
            else if (Mp4Containers.Contains(box.Type))
                WalkMp4Container(output, box.Start + box.Header, box.End, 1, state, null, box.Type);
        }

        // An mdat is kept when a chunk offset points into it, or when it follows a fragment's moof.
        state.Offsets.Sort();
        var kept = new bool[boxes.Count];
        for (var i = 0; i < boxes.Count; i++)
        {
            var box = boxes[i];
            if (box.Type != "mdat")
                continue;
            if (i > 0 && boxes[i - 1].Type == "moof")
            {
                kept[i] = true;
                continue;
            }

            var dataStart = box.Start + box.Header;
            int lo = 0, hi = state.Offsets.Count;
            while (lo < hi)
            {
                var mid = (lo + hi) >>> 1;
                if (state.Offsets[mid] < dataStart)
                    lo = mid + 1;
                else
                    hi = mid;
            }

            kept[i] = lo < state.Offsets.Count && state.Offsets[lo] < box.End;
            if (!kept[i])
                Neutralise(output, box, true);
        }

        var sizes = new Sizes();
        var videoTracks = 0;
        var metadata = new List<Track>();
        foreach (var t in state.Tracks)
        {
            if (Mp4MetadataHandlers.Contains(t.Handler) || t.Entries.Any(e => Mp4MetadataEntries.Contains(e.Type)))
                metadata.Add(t);
            if (t.Tkhd is { W: > 0, H: > 0 } tkhd)
                sizes.Add(tkhd);

            // Every picture sample entry is checked, whatever the track's handler says.
            foreach (var e in t.Entries)
            {
                if (Mp4VisualEntries.Contains(e.Type) && e.W > 0 && e.H > 0)
                    sizes.Add(e.W, e.H);
            }

            if (t.Handler != "vide")
                continue;

            // A video track must say how big it is, in tkhd and in its sample entry (what decoders use).
            videoTracks++;
            if (t.Tkhd is not { W: > 0, H: > 0 } || t.Entries.Count == 0)
                throw Fail();
            foreach (var e in t.Entries)
            {
                if (e.W == 0 || e.H == 0)
                    throw Fail();
                if (!Mp4VisualEntries.Contains(e.Type))
                    sizes.Add(e.W, e.H);
            }
        }

        if (videoTracks == 0)
            throw new NoVideoException();

        // GPS and sensor readings live in the metadata tracks' samples: zero them, or refuse the file.
        var metadataTrack = metadata.Count > 0 && !allowMetadataTracks && !ZeroMetadataSamples(output, boxes, kept, state.Tracks, metadata);
        return new Parsed(output, sizes, 1, metadataTrack);
    }

    // --- WebM ---------------------------------------------------------------------------------
    // Cut to the Segment's size, or, for an unknown-size Segment (what browsers record), after the
    // last element that belongs to it; replace Tags, Attachments, Chapters and Cues, and any element
    // a player does not need inside Info, Tracks, a TrackEntry, Video, Audio or a BlockGroup, with
    // Void elements of the same length. Only DocType "webm" with VP8 or VP9 video and Opus or Vorbis
    // audio: every video frame's own size is checked, because a decoder allocates what the frame
    // declares, whatever the track says.

    private const long EbmlHeader = 0x1A45DFA3;
    private const long DocType = 0x4282;
    private const long Segment = 0x18538067;
    private const long SeekHead = 0x114D9B74;
    private const long Cluster = 0x1F43B675;
    private const long Tracks = 0x1654AE6B;
    private const long Tags = 0x1254C367;
    private const long Attachments = 0x1941A469;
    private const long Chapters = 0x1043A770;
    private const long Cues = 0x1C53BB6B;
    private const long Void = 0xEC;
    private const long Crc32 = 0xBF;
    private const long Info = 0x1549A966;
    private const long Title = 0x7BA9;
    private const long DateUtc = 0x4461;
    private const long MuxingApp = 0x4D80;
    private const long WritingApp = 0x5741;
    private const long TrackEntry = 0xAE;
    private const long TrackNumber = 0xD7;
    private const long TrackType = 0x83;
    private const long CodecId = 0x86;
    private const long ContentEncodings = 0x6D80;
    private const long Video = 0xE0;
    private const long Audio = 0xE1;
    private const long PixelWidth = 0xB0;
    private const long PixelHeight = 0xBA;
    private const long Seek = 0x4DBB;
    private const long SimpleBlock = 0xA3;
    private const long BlockGroup = 0xA0;
    private const long Block = 0xA1;
    private const long EncryptedBlock = 0xAF;

    /// <summary>EBMLVersion, EBMLReadVersion, EBMLMaxIDLength, EBMLMaxSizeLength, DocType, DocTypeVersion, DocTypeReadVersion, Void, CRC-32.</summary>
    private static readonly HashSet<long> EbmlHeaderChildren = [0x4286, 0x42F7, 0x42F2, 0x42F3, DocType, 0x4287, 0x4285, Void, Crc32];
    private static readonly HashSet<long> SegmentChildren = [SeekHead, Info, Tracks, Cluster, Cues, Attachments, Chapters, Tags, Void, Crc32];

    /// <summary>Timestamp, Position, PrevSize, SimpleBlock, BlockGroup, EncryptedBlock, SilentTracks, Void, CRC-32.</summary>
    private static readonly HashSet<long> ClusterChildren = [0xE7, 0xA7, 0xAB, SimpleBlock, BlockGroup, EncryptedBlock, 0x5854, Void, Crc32];

    /// <summary>SeekID (an element id, at most 4 bytes) and SeekPosition (at most 8 bytes).</summary>
    private static readonly Dictionary<long, long> SeekFields = new() { [0x53AB] = 4, [0x53AC] = 8 };

    /// <summary>TimestampScale, Duration, MuxingApp, WritingApp, Title, DateUTC: the rest of Info is voided.</summary>
    private static readonly HashSet<long> InfoChildren = [0x2AD7B1, 0x4489, MuxingApp, WritingApp, Title, DateUtc];

    /// <summary>A muxer name is kept, so it may be no longer than a real one.</summary>
    private const long MaxMuxerName = 64;

    /// <summary>
    /// What a player needs from a TrackEntry: number, UID, type, flags, caches, durations, languages,
    /// codec, its private data, delay and pre-roll, Video, Audio, ContentEncodings (refused). The rest
    /// (Name, CodecName, BlockAdditionMapping, TrackOperation...) is voided.
    /// </summary>
    private static readonly HashSet<long> TrackEntryChildren =
    [
        TrackNumber, 0x73C5, TrackType, 0xB9, 0x88, 0x55AA, 0x55AB, 0x55AC, 0x55AD, 0x55AE, 0x55AF, 0x9C, 0x6DE7, 0x6DF8,
        0x23E383, 0x234E7A, 0x55EE, 0x22B59C, 0x22B59D, CodecId, 0x63A2, 0x56AA, 0x56BB, Video, Audio, ContentEncodings,
    ];

    /// <summary>Interlacing, stereo, alpha, pixel and display sizes, crop, colour, projection, frame rate.</summary>
    private static readonly HashSet<long> VideoChildren =
    [
        0x9A, 0x9D, 0x53B8, 0x53C0, PixelWidth, PixelHeight, 0x54AA, 0x54BB, 0x54CC, 0x54DD, 0x54B0, 0x54BA, 0x54B2, 0x54B3,
        0x2EB524, 0x2FB523, 0x2383E3, 0x55B0, 0x7670,
    ];

    /// <summary>Sampling frequencies, channels, bit depth, emphasis.</summary>
    private static readonly HashSet<long> AudioChildren = [0xB5, 0x78B5, 0x9F, 0x6264, 0x52F1];

    /// <summary>Block, BlockDuration, ReferencePriority, ReferenceBlock, DiscardPadding: BlockAdditions and the rest are voided.</summary>
    private static readonly HashSet<long> BlockGroupChildren = [Block, 0x9B, 0xFA, 0xFB, 0x75A2];

    /// <summary>Track numbers past this are refused, so every implementation reads them exactly.</summary>
    private const long MaxTrackNumber = 0xFFFFFFFF;

    private static readonly HashSet<string> VideoCodecs = ["V_VP8", "V_VP9"];
    private static readonly HashSet<string> AudioCodecs = ["A_OPUS", "A_VORBIS"];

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

    /// <summary>Visits the children of a known-size element; any child that does not fit is malformed.</summary>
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

    /// <summary>An EBML unsigned integer: at most 8 bytes, read without wrapping; above long.MaxValue it is clamped there.</summary>
    private static long Uint(byte[] b, Element e)
    {
        if (e.End!.Value - e.Data > 8)
            throw Fail();
        ulong v = 0;
        for (var i = e.Data; i < e.End.Value; i++)
            v = (v << 8) | b[i];
        return v > long.MaxValue ? long.MaxValue : (long)v;
    }

    /// <summary>A short EBML string (DocType, CodecID) without its zero padding; anything over 32 bytes is none we accept.</summary>
    private static string WebmString(byte[] b, Element e)
    {
        var end = e.End!.Value;
        if (end - e.Data > 32)
            return "";
        while (end > e.Data && b[end - 1] == 0)
            end--;
        return System.Text.Encoding.Latin1.GetString(b, (int)e.Data, (int)(end - e.Data));
    }

    /// <summary>A track a block may name: video frames are checked, audio frames are not.</summary>
    private readonly record struct WebmTrack(bool Video, string Codec);

    private sealed class WebmState
    {
        public Sizes Sizes { get; } = new();

        /// <summary>Elements whose content is zeroed, length kept: Void, Info Title and DateUTC.</summary>
        public List<Element> Zero { get; } = [];

        /// <summary>Elements replaced with a Void of the same length.</summary>
        public List<Element> Voided { get; } = [];

        /// <summary>The tracks by TrackNumber, once Tracks has been read: a block before then is malformed.</summary>
        public Dictionary<long, WebmTrack>? Tracks { get; set; }

        public int VideoTracks { get; set; }
    }

    /// <summary>
    /// Visits the children of <paramref name="parent"/> a player needs (<paramref name="known"/>);
    /// zeroes Voids, keeps CRC-32s, and replaces anything else with a Void of the same length.
    /// </summary>
    private static void KnownChildren(byte[] b, Element parent, HashSet<long> known, WebmState s, Action<Element> visit)
    {
        Children(b, parent, c =>
        {
            if (c.Id == Void)
                s.Zero.Add(c);
            else if (c.Id == Crc32)
                return;
            else if (known.Contains(c.Id))
                visit(c);
            else
                s.Voided.Add(c);
        });
    }

    /// <summary>The EBML header holds its known fields, each once, and says DocType "webm" (not Matroska).</summary>
    private static void WebmHeader(byte[] b, Element header, List<Element> zero)
    {
        var docType = "";
        var seen = new HashSet<long>();
        Children(b, header, c =>
        {
            if (!EbmlHeaderChildren.Contains(c.Id))
                throw Fail();
            if (c.Id == Void)
            {
                zero.Add(c);
                return;
            }
            if (c.Id == Crc32)
                return;
            // Each field once: a second DocType must not override the first.
            if (!seen.Add(c.Id))
                throw Fail();
            if (c.Id == DocType)
                docType = WebmString(b, c);
        });
        if (docType != "webm")
            throw Fail();
    }

    /// <summary>A SeekHead holds Seek entries of a SeekID and a SeekPosition, and nothing else.</summary>
    private static void WebmSeekHead(byte[] b, Element seekHead, List<Element> zero)
    {
        Children(b, seekHead, seek =>
        {
            if (seek.Id == Void)
                zero.Add(seek);
            else if (seek.Id != Seek && seek.Id != Crc32)
                throw Fail();
            if (seek.Id != Seek)
                return;
            Children(b, seek, field =>
            {
                if (field.Id == Void)
                    zero.Add(field);
                else if (field.Id != Crc32 && !(SeekFields.TryGetValue(field.Id, out var max) && field.End!.Value - field.Data <= max))
                    throw Fail();
            });
        });
    }

    /// <summary>
    /// Reads Tracks: every TrackEntry is a video track (TrackType 1 or a Video element) in VP8 or VP9,
    /// with a non-zero PixelWidth and PixelHeight, or an audio track in Opus or Vorbis; none may have
    /// ContentEncodings (compressed or encrypted frames would hide their headers).
    /// </summary>
    private static void WebmTracks(byte[] b, Element tracks, WebmState s)
    {
        if (s.Tracks is not null)
            throw Fail();
        var declared = new Dictionary<long, WebmTrack>();
        KnownChildren(b, tracks, [TrackEntry], s, entry =>
        {
            var (number, track) = WebmTrackEntry(b, entry, s);
            if (number == 0 || number > MaxTrackNumber || !declared.TryAdd(number, track))
                throw Fail();
        });
        s.Tracks = declared;
    }

    private static (long Number, WebmTrack Track) WebmTrackEntry(byte[] b, Element entry, WebmState s)
    {
        long type = 0;
        long number = 0;
        var codec = "";
        Element? video = null;
        KnownChildren(b, entry, TrackEntryChildren, s, c =>
        {
            if (c.Id == TrackType)
                type = Uint(b, c);
            else if (c.Id == TrackNumber)
                number = Uint(b, c);
            else if (c.Id == CodecId)
                codec = WebmString(b, c);
            else if (c.Id == Video)
                video = c;
            else if (c.Id == ContentEncodings)
                throw Fail();
            else if (c.Id == Audio)
                KnownChildren(b, c, AudioChildren, s, _ => { });
        });
        var isVideo = type == 1 || video is not null;
        if (!(isVideo ? VideoCodecs : AudioCodecs).Contains(codec))
            throw Fail();
        if (isVideo)
        {
            s.VideoTracks++;
            if (video is not { } v)
                throw Fail();
            WebmVideoSize(b, v, s);
        }
        return (number, new WebmTrack(isVideo, codec));
    }

    private static void WebmVideoSize(byte[] b, Element video, WebmState s)
    {
        long w = 0, h = 0;
        KnownChildren(b, video, VideoChildren, s, field =>
        {
            if (field.Id == PixelWidth)
                w = Uint(b, field);
            else if (field.Id == PixelHeight)
                h = Uint(b, field);
        });
        if (w == 0 || h == 0)
            throw Fail();
        s.Sizes.Add(w, h);
    }

    /// <summary>A block's track number: an EBML variable-size integer, marker bit removed, and its length in bytes.</summary>
    private static (long Number, int Length) WebmTrackNumber(byte[] b, long at, long end)
    {
        if (at >= end || b[at] == 0)
            throw Fail();
        int lead = b[at];
        var length = 1;
        while ((lead & (0x80 >> (length - 1))) == 0)
            length++;
        if (at + length > end)
            throw Fail();
        long value = lead & (0xFF >> length);
        for (var i = 1; i < length; i++)
            value = (value * 256) + b[at + i];
        return (value, length);
    }

    /// <summary>
    /// A SimpleBlock or a BlockGroup's Block: track number, 2-byte timecode, flags, then the frame. The
    /// track must be declared; a video frame is never laced, and the size it declares is checked.
    /// </summary>
    private static void WebmBlock(byte[] b, Element block, WebmState s)
    {
        if (s.Tracks is null)
            throw Fail();
        var end = block.End!.Value;
        var (number, length) = WebmTrackNumber(b, block.Data, end);
        var flags = block.Data + length + 2;
        if (flags >= end)
            throw Fail();
        if (!s.Tracks.TryGetValue(number, out var track))
            throw Fail();
        if (!track.Video)
            return;
        if (((b[flags] >> 1) & 3) != 0)
            throw Fail();
        var frame = b.AsSpan((int)flags + 1, (int)(end - flags - 1));
        try
        {
            if (track.Codec == "V_VP8")
            {
                if (Codecs.Vp8FrameSize(frame) is { } size)
                    s.Sizes.Add(size);
            }
            else
            {
                foreach (var size in Codecs.Vp9FrameSizes(frame))
                    s.Sizes.Add(size);
            }
        }
        catch (MalformedStreamException)
        {
            throw Fail();
        }
    }

    private static void WebmClusterChild(byte[] b, Element c, WebmState s)
    {
        if (c.Id == Void)
            s.Zero.Add(c);
        else if (c.Id == SimpleBlock)
            WebmBlock(b, c, s);
        else if (c.Id == EncryptedBlock)
            throw Fail();
        else if (c.Id == BlockGroup)
            KnownChildren(b, c, BlockGroupChildren, s, g =>
            {
                if (g.Id == Block)
                    WebmBlock(b, g, s);
            });
    }

    /// <summary>Info: Title and DateUTC zeroed, muxer names kept but short, everything a player does not need voided.</summary>
    private static void WebmInfo(byte[] b, Element info, WebmState s)
    {
        KnownChildren(b, info, InfoChildren, s, c =>
        {
            if (c.Id is Title or DateUtc)
                s.Zero.Add(c);
            else if (c.Id is MuxingApp or WritingApp && c.End!.Value - c.Data > MaxMuxerName)
                throw Fail();
        });
    }

    private static void WebmSegmentChild(byte[] b, Element e, WebmState s)
    {
        if (e.Id is Tags or Attachments or Chapters or Cues)
            s.Voided.Add(e);
        else if (e.Id == Void)
            s.Zero.Add(e);
        else if (e.Id == Tracks)
            WebmTracks(b, e, s);
        else if (e.Id == SeekHead)
            WebmSeekHead(b, e, s.Zero);
        else if (e.Id == Info)
            WebmInfo(b, e, s);
        else if (e.Id == Cluster)
            Children(b, e, c => WebmClusterChild(b, c, s));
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
        var s = new WebmState();
        WebmHeader(b, h.Value, s.Zero);
        var segment = ReadElement(b, headerEnd, b.Length);
        if (segment is not { Id: Segment } seg)
            throw Fail();
        var known = seg.End is not null;
        if (known && seg.End!.Value > b.Length)
            throw Fail();
        var limit = known ? seg.End!.Value : b.Length;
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
                    WebmClusterChild(b, c, s);
                    q = childEnd;
                }

                if (!stopped)
                    pos = q;
                continue;
            }

            if (e.End.Value > limit)
                throw Fail();
            WebmSegmentChild(b, e, s);
            pos = e.End.Value;
        }

        if (pos >= limit)
            cut = limit;
        if (s.VideoTracks == 0)
            throw new NoVideoException();
        var output = b.AsSpan(0, (int)cut).ToArray();
        foreach (var e in s.Zero)
            output.AsSpan((int)e.Data, (int)(e.End!.Value - e.Data)).Clear();
        foreach (var e in s.Voided)
            VoidElement((int)(e.End!.Value - e.Start)).CopyTo(output, (int)e.Start);
        return new Parsed(output, s.Sizes, 1);
    }
}
