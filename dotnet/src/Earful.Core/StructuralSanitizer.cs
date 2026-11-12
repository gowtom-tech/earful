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
    // Cut after the last top-level box; turn location, metadata and side boxes (udta, meta, uuid,
    // XMP_, ©xyz, wide, emsg, pdin, sidx, prft), unknown boxes in the movie and fragment structure,
    // and any mdat no chunk offset points into, into free boxes of the same size with zeroed content,
    // and zero existing free/skip boxes, so every chunk offset stays valid. Video is H.264 or HEVC:
    // every SPS, in the sample entry or in a sample, is read for the size a decoder allocates, and
    // every video sample must be well-formed NAL units. Every byte of a kept mdat that no sample
    // covers is zeroed. Timed metadata and text tracks (GPS, sensors, subtitles) are zeroed, or the
    // file refused when that cannot be done safely, unless allowed.

    private static readonly HashSet<string> Mp4Top =
        ["ftyp", "moov", "mdat", "free", "skip", "wide", "moof", "mfra", "styp", "sidx", "ssix", "prft", "pdin", "emsg", "uuid", "meta", "udta"];

    private static readonly HashSet<string> Mp4Neutralise = ["udta", "meta", "uuid", "XMP_", "©xyz", "wide", "emsg", "pdin", "sidx", "prft"];
    private static readonly HashSet<string> Mp4Containers = ["moov", "trak", "mdia", "minf", "dinf", "stbl", "edts", "mvex", "moof", "traf", "mfra"];

    /// <summary>Containers whose children must be known boxes: anything else becomes a zeroed free box.</summary>
    private static readonly HashSet<string> Mp4StrictContainers = ["moov", "trak", "mdia", "minf", "stbl", "mvex", "moof", "traf"];

    /// <summary>The boxes the movie and fragment structure may hold (ISO 14496-12); the rest are neutralised.</summary>
    private static readonly HashSet<string> Mp4KnownChildren =
    [
        .. Mp4Containers, .. Mp4Neutralise,
        "free", "skip", "mvhd", "tkhd", "tref", "elst", "mdhd", "hdlr", "vmhd", "smhd", "nmhd", "sthd", "hmhd", "dref", "stsd", "stts",
        "ctts", "cslg", "stss", "stps", "sdtp", "sbgp", "sgpd", "stsz", "stz2", "stsc", "stco", "co64", "subs", "saiz", "saio", "mehd",
        "trex", "leva", "mfhd", "tfhd", "tfdt", "trun", "senc", "iods",
    ];

    /// <summary>ftyp and styp hold a major brand, a minor version and compatible brands: 14 of them at most.</summary>
    private const int MaxBrandsPayload = 64;

    /// <summary>Containers nested deeper than this below the top level are refused (moov's children are level 1).</summary>
    private const int MaxMp4Depth = 16;

    /// <summary>
    /// Track handlers and sample entries that carry timed metadata or text: GoPro GPMF, Android camm,
    /// QuickTime mebx, subtitles and captions (which can hold anything, the location included).
    /// </summary>
    private static readonly HashSet<string> Mp4MetadataHandlers = ["meta", "camm", "text", "sbtl", "subt"];

    private static readonly HashSet<string> Mp4MetadataEntries = ["gpmd", "camm", "mebx", "mett", "metx", "urim", "tx3g", "wvtt", "stpp", "c608", "c708"];

    /// <summary>The only video an MP4 may carry: H.264 or HEVC, whose parameter sets say what a decoder allocates.</summary>
    private static readonly HashSet<string> Mp4AvcEntries = ["avc1", "avc3"];

    private static readonly HashSet<string> Mp4HevcEntries = ["hvc1", "hev1"];

    /// <summary>A VisualSampleEntry's fixed fields (ISO 14496-12 12.1.3), before its child boxes.</summary>
    private const int VisualEntryFields = 78;

    private readonly record struct Box(string Type, int Start, int Header, int End);

    private readonly record struct SampleEntry(Box Box, long W, long H)
    {
        public string Type => Box.Type;
    }

    /// <summary>How a video track's samples are read: NAL units behind big-endian lengths of <c>LengthSize</c> bytes.</summary>
    private readonly record struct VideoStream(bool Hevc, int LengthSize);

    private sealed class Track
    {
        /// <summary>track_ID from tkhd, which fragments refer to.</summary>
        public long Id { get; set; }

        /// <summary>From the hdlr directly under mdia (QuickTime puts a second, dhlr, hdlr under minf).</summary>
        public string Handler { get; set; } = "";

        public (long W, long H)? Tkhd { get; set; }

        public List<SampleEntry> Entries { get; } = [];

        /// <summary>Sample sizes: stsz (constant or listed, Field 32) or stz2 (packed fields of 4, 8 or 16 bits).</summary>
        public (long Count, long Constant, int At, int Field)? SampleSizes { get; set; }

        /// <summary>stsc: entry count and where its 12-byte entries start.</summary>
        public (long Count, int At)? Stsc { get; set; }

        /// <summary>This track's chunk offsets, from stco or co64.</summary>
        public List<long> Chunks { get; } = [];

        /// <summary>Set for a track with checked picture entries.</summary>
        public VideoStream? Video { get; set; }

        public bool Metadata { get; set; }
    }

    private sealed class Mp4State
    {
        public List<Track> Tracks { get; } = [];

        /// <summary>Every chunk offset from stco and co64.</summary>
        public List<long> Offsets { get; } = [];

        /// <summary>Samples and chunks the tables and fragments declare, all tracks together, against MaxVideoSamples.</summary>
        public long Samples { get; set; }

        public long Chunks { get; set; }

        public long MaxSamples { get; init; }

        /// <summary>trex default_sample_size by track_ID, for fragments whose tfhd gives none.</summary>
        public Dictionary<long, long> TrexSizes { get; } = [];
    }

    /// <summary>Sample entries that are pictures: their width and height are checked on every track.</summary>
    private static readonly HashSet<string> Mp4VisualEntries =
    [
        "avc1", "avc2", "avc3", "avc4", "hvc1", "hev1", "dvh1", "dvhe", "dva1", "dvav", "vvc1", "vvi1", "evc1", "av01", "vp08", "vp09",
        "mp4v", "s263", "h263", "encv", "jpeg", "mjpa", "mjpb", "mjp2", "png ", "apch", "apcn", "apcs", "apco", "ap4h", "ap4x",
        "raw ", "2vuy", "yuv2", "cvid", "SVQ3", "dvc ", "dvcp", "vc-1", "avs3",
    ];

    /// <summary>A 64-bit big-endian number; anything past 2^53 becomes 2^53 - 1, which fits nowhere (as in TypeScript).</summary>
    private static long U64Be(byte[] b, int at)
    {
        long high = U32Be(b, at);
        return high > 0x1FFFFF ? 9007199254740991L : (high * 0x100000000L) + U32Be(b, at + 4);
    }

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
            size = U64Be(b, (int)pos + 8);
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

    /// <summary>Visits each child box of [start, end); a child that does not fit is malformed.</summary>
    private static void Mp4Children(byte[] b, int start, int end, Action<Box> visit)
    {
        for (var pos = start; pos < end;)
        {
            var box = ReadBox(b, pos, end) ?? throw Fail();
            visit(box);
            pos = box.End;
        }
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

    /// <summary>Side boxes, free space and boxes unknown to a strict container: zeroed (renamed free). True when it was one.</summary>
    private static bool Neutralised(byte[] output, Box box, string parent)
    {
        var unknown = Mp4StrictContainers.Contains(parent) && !Mp4KnownChildren.Contains(box.Type);
        var free = box.Type is "free" or "skip";
        if (!free && !unknown && !Mp4Neutralise.Contains(box.Type))
            return false;
        Neutralise(output, box, !free);
        return true;
    }

    private static void WalkMp4Container(byte[] output, int start, int end, int level, Mp4State state, Track? track, string parent)
    {
        if (level > MaxMp4Depth)
            throw Fail();
        Mp4Children(output, start, end, box =>
        {
            var p = box.Start + box.Header;
            if (Neutralised(output, box, parent))
                return;
            if (box.Type == "trak")
            {
                var t = new Track();
                state.Tracks.Add(t);
                WalkMp4Container(output, p, box.End, level + 1, state, t, box.Type);
            }
            else if (Mp4Containers.Contains(box.Type))
            {
                WalkMp4Container(output, p, box.End, level + 1, state, track, box.Type);
            }
            else if (box.Type is "stco" or "co64")
            {
                Mp4ChunkOffsets(output, box, state, track);
            }
            else if (box.Type == "trex")
            {
                Mp4Trex(output, box, state);
            }
            else if (track is not null)
            {
                Mp4TrackBox(output, box, state, track, parent);
            }
        });
    }

    /// <summary>tkhd, hdlr, stsd and the sample tables of one track.</summary>
    private static void Mp4TrackBox(byte[] output, Box box, Mp4State state, Track track, string parent)
    {
        var p = box.Start + box.Header;
        if (box.Type == "tkhd")
        {
            Mp4Tkhd(output, box, track);
        }
        else if (box.Type == "hdlr" && parent == "mdia")
        {
            if (p + 12 > box.End)
                throw Fail();
            track.Handler = FourCc(output, p + 8);
        }
        else if (box.Type == "stsd")
        {
            Mp4Stsd(output, box, track);
        }
        else if (box.Type is "stsz" or "stz2")
        {
            Mp4SampleSizes(output, box, state, track);
        }
        else if (box.Type == "stsc")
        {
            var (first, count) = FullBoxEntries(output, box, 12);
            track.Stsc = (count, first);
        }
    }

    private static void Mp4Stsd(byte[] output, Box box, Track track)
    {
        var (first, count) = FullBoxEntries(output, box, 8);
        var q = first;
        for (long i = 0; i < count; i++)
        {
            var entry = ReadBox(output, q, box.End) ?? throw Fail();

            // VisualSampleEntry: width and height at offset 24 of the payload (0 when too short to say).
            var visual = entry.End - entry.Start >= entry.Header + 28;
            var at = entry.Start + entry.Header;
            track.Entries.Add(new SampleEntry(entry, visual ? U16Be(output, at + 24) : 0, visual ? U16Be(output, at + 26) : 0));
            q = entry.End;
        }
    }

    /// <summary>stsz (a constant size, or one 32-bit size per sample) or stz2 (packed 4, 8 or 16-bit sizes).</summary>
    private static void Mp4SampleSizes(byte[] output, Box box, Mp4State state, Track track)
    {
        var p = box.Start + box.Header;
        if (p + 12 > box.End)
            throw Fail();
        long count = U32Be(output, p + 8);
        long room = box.End - p - 12;
        if (box.Type == "stsz")
        {
            long constant = U32Be(output, p + 4);
            if (constant == 0 && count * 4 > room)
                throw Fail();
            track.SampleSizes = (count, constant, p + 12, 32);
        }
        else
        {
            int field = output[p + 7];
            if (field is not (4 or 8 or 16) || ((count * field) + 7) / 8 > room)
                throw Fail();
            track.SampleSizes = (count, 0, p + 12, field);
        }

        CountSamples(state, count);
    }

    private static void CountSamples(Mp4State state, long count)
    {
        state.Samples += count;
        if (state.Samples > state.MaxSamples)
            throw Fail();
    }

    /// <summary>tkhd: track_ID, and the width and height in 16.16 fixed point at the end.</summary>
    private static void Mp4Tkhd(byte[] output, Box box, Track track)
    {
        var p = box.Start + box.Header;
        if (p + 1 > box.End)
            throw Fail();
        var v1 = output[p] == 1;
        var at = v1 ? p + 88 : p + 76;
        if (at + 8 > box.End)
            throw Fail();
        track.Id = U32Be(output, v1 ? p + 20 : p + 12);
        track.Tkhd = (U32Be(output, at) >> 16, U32Be(output, at + 4) >> 16);
    }

    private static void Mp4ChunkOffsets(byte[] output, Box box, Mp4State state, Track? track)
    {
        var wide = box.Type == "co64";
        var (first, count) = FullBoxEntries(output, box, wide ? 8 : 4);
        state.Chunks += count;
        if (state.Chunks > state.MaxSamples)
            throw Fail();
        for (long i = 0; i < count; i++)
        {
            var offset = wide ? U64Be(output, first + (int)(i * 8)) : U32Be(output, first + (int)(i * 4));
            state.Offsets.Add(offset);
            track?.Chunks.Add(offset);
        }
    }

    /// <summary>trex: a track's defaults for fragments; only default_sample_size is needed to locate samples.</summary>
    private static void Mp4Trex(byte[] output, Box box, Mp4State state)
    {
        var p = box.Start + box.Header;
        if (p + 24 > box.End)
            throw Fail();
        state.TrexSizes[U32Be(output, p + 4)] = U32Be(output, p + 16);
    }

    // --- Video streams: the sample entry's configuration, and every sample's NAL units -----------

    /// <summary>Reads one SPS for its size; a stream that cannot be read is a damaged file.</summary>
    private static void ReadSps(ReadOnlySpan<byte> nal, bool hevc, Sizes sizes)
    {
        try
        {
            sizes.Add(hevc ? Codecs.HevcSpsSize(nal) : Codecs.H264SpsSize(nal));
        }
        catch (MalformedStreamException)
        {
            throw Fail();
        }
    }

    private static bool IsSps(byte header, bool hevc) => hevc ? ((header >> 1) & 0x3F) == 33 : (header & 0x1F) == 7;

    /// <summary>One parameter set behind a 16-bit length at <paramref name="at"/>, within <paramref name="end"/>: returns where the next starts.</summary>
    private static int ConfigUnit(byte[] output, int at, int end, bool hevc, Sizes? sizes)
    {
        if (at + 2 > end)
            throw Fail();
        var length = U16Be(output, at);
        if (at + 2 + length > end)
            throw Fail();
        if (sizes is not null)
            ReadSps(output.AsSpan(at + 2, length), hevc, sizes);
        return at + 2 + length;
    }

    /// <summary>avcC (ISO 14496-15 5.3.3.1): NAL length size, then each SPS. Returns the length size and the SPS count.</summary>
    private static (int LengthSize, int SpsCount) AvcConfig(byte[] output, Box box, Sizes sizes)
    {
        var p = box.Start + box.Header;
        if (p + 6 > box.End)
            throw Fail();
        var count = output[p + 5] & 0x1F;
        var q = p + 6;
        for (var i = 0; i < count; i++)
            q = ConfigUnit(output, q, box.End, false, sizes);
        return ((output[p + 4] & 3) + 1, count);
    }

    /// <summary>hvcC (ISO 14496-15 8.3.3.1): NAL length size, then arrays of parameter sets by NAL type.</summary>
    private static (int LengthSize, int SpsCount) HevcConfig(byte[] output, Box box, Sizes sizes)
    {
        var p = box.Start + box.Header;
        if (p + 23 > box.End)
            throw Fail();
        var q = p + 23;
        var spsCount = 0;
        for (var a = 0; a < output[p + 22]; a++)
        {
            if (q + 3 > box.End)
                throw Fail();
            var sps = (output[q] & 0x3F) == 33;
            var count = U16Be(output, q + 1);
            q += 3;
            for (var i = 0; i < count; i++)
                q = ConfigUnit(output, q, box.End, true, sps ? sizes : null);
            if (sps)
                spsCount += count;
        }

        return ((output[p + 21] & 3) + 1, spsCount);
    }

    /// <summary>
    /// A video sample entry must be avc1 or avc3 with an avcC, or hvc1 or hev1 with an hvcC; every SPS in
    /// it is read for its size. avc1 and hvc1 keep their parameter sets there, so need one SPS at least.
    /// </summary>
    private static VideoStream VideoEntry(byte[] output, SampleEntry entry, Sizes sizes)
    {
        var hevc = Mp4HevcEntries.Contains(entry.Type);
        if (!hevc && !Mp4AvcEntries.Contains(entry.Type))
            throw Fail();
        Box? config = null;
        Mp4Children(output, entry.Box.Start + entry.Box.Header + VisualEntryFields, entry.Box.End, child =>
        {
            if (child.Type == (hevc ? "hvcC" : "avcC"))
                config = child;
        });
        if (config is not { } c)
            throw Fail();
        var (lengthSize, spsCount) = hevc ? HevcConfig(output, c, sizes) : AvcConfig(output, c, sizes);
        if (spsCount == 0 && entry.Type is "avc1" or "hvc1")
            throw Fail();
        return new VideoStream(hevc, lengthSize);
    }

    /// <summary>A video stream: every one of its entries checked, and all of them read the same way.</summary>
    private static VideoStream VideoStreamOf(byte[] output, IEnumerable<SampleEntry> entries, Sizes sizes)
    {
        VideoStream? stream = null;
        foreach (var entry in entries)
        {
            var s = VideoEntry(output, entry, sizes);
            if (stream is { } previous && previous != s)
                throw Fail();
            stream = s;
        }

        return stream ?? throw Fail();
    }

    /// <summary>A video sample is a run of NAL units behind their lengths: none may overrun it, and every SPS is read.</summary>
    private static void VideoSample(byte[] output, long start, long end, VideoStream stream, Sizes sizes)
    {
        var q = start;
        while (q < end)
        {
            if (q + stream.LengthSize > end)
                throw Fail();
            long length = 0;
            for (var i = 0; i < stream.LengthSize; i++)
                length = (length * 256) + output[q + i];
            q += stream.LengthSize;
            if (length > end - q)
                throw Fail();
            if (length > 0 && IsSps(output[q], stream.Hevc))
                ReadSps(output.AsSpan((int)q, (int)length), stream.Hevc, sizes);
            q += length;
        }
    }

    // --- Where the samples are: sample tables and fragments --------------------------------------

    /// <summary>Sample <paramref name="i"/>'s size from stsz or stz2.</summary>
    private static long SampleSize(byte[] output, (long Count, long Constant, int At, int Field) sizes, long i) => sizes.Field switch
    {
        32 => sizes.Constant != 0 ? sizes.Constant : U32Be(output, sizes.At + (int)(i * 4)),
        16 => U16Be(output, sizes.At + (int)(i * 2)),
        8 => output[sizes.At + (int)i],
        _ => i % 2 == 0 ? output[sizes.At + (int)(i >> 1)] >> 4 : output[sizes.At + (int)(i >> 1)] & 0x0F,
    };

    /// <summary>
    /// Where a track's samples lie, one run per chunk (a chunk's samples are contiguous): its offset and
    /// the sum of its samples' sizes, with the first sample's index. Null when the tables do not agree,
    /// or declare more sample bytes than the kept mdats hold. Work grows with the chunks and samples
    /// the tables hold, never with what they declare beyond the file.
    /// </summary>
    private static List<(long Start, long End, long First)>? TrackRuns(byte[] output, Track t, long mdatBytes)
    {
        if (t.SampleSizes is not { } sizes || sizes.Count == 0)
            return [];
        if (t.Stsc is not { Count: > 0 } stsc || t.Chunks.Count == 0)
            return null;
        var runs = new List<(long Start, long End, long First)>();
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
                if (ChunkLength(output, sizes, sample, perChunk) is not { } length)
                    return null;
                total += length;
                if (total > mdatBytes)
                    return null;
                var start = t.Chunks[(int)(c - 1)];
                runs.Add((start, start + length, sample));
                sample += perChunk;
            }
        }

        return sample == sizes.Count ? runs : null;
    }

    /// <summary>
    /// The sum of <paramref name="perChunk"/> sample sizes from <paramref name="first"/>; null on
    /// overflow (with MaxVideoSamples raised, size x count can pass long.MaxValue, and a wrapped length
    /// would slip past the bounds checks).
    /// </summary>
    private static long? ChunkLength(byte[] output, (long Count, long Constant, int At, int Field) sizes, long first, long perChunk)
    {
        try
        {
            checked
            {
                if (sizes.Field == 32 && sizes.Constant != 0)
                    return sizes.Constant * perChunk;
                long length = 0;
                for (long k = 0; k < perChunk; k++)
                    length += SampleSize(output, sizes, first + k);
                return length;
            }
        }
        catch (OverflowException)
        {
            return null;
        }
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

    /// <summary>Sorts runs and merges those that touch or overlap.</summary>
    private static List<(long Start, long End)> MergeRuns(IEnumerable<(long Start, long End)> runs)
    {
        var sorted = runs.OrderBy(r => r.Start).ToList();
        var merged = new List<(long Start, long End)>();
        foreach (var (s, e) in sorted)
        {
            if (merged.Count > 0 && s <= merged[^1].End)
                merged[^1] = (merged[^1].Start, Math.Max(merged[^1].End, e));
            else
                merged.Add((s, e));
        }

        return merged;
    }

    /// <summary>Everything one pass over the samples needs.</summary>
    private sealed class SampleScan
    {
        public required byte[] Output { get; init; }

        public required Sizes Sizes { get; init; }

        /// <summary>The data of every kept mdat, in file order.</summary>
        public required List<(long Start, long End)> Regions { get; init; }

        /// <summary>Runs of samples that are kept: video, audio and other media, and metadata when allowed.</summary>
        public List<(long Start, long End)> Kept { get; } = [];

        /// <summary>Runs of metadata samples to zero (empty when metadata tracks are allowed).</summary>
        public List<(long Start, long End)> Metadata { get; } = [];

        public bool AllowMetadata { get; init; }

        public bool InsideRegion((long Start, long End) run)
        {
            var i = LastStartingAtOrBefore(Regions, run.Start);
            return i >= 0 && run.End <= Regions[i].End;
        }
    }

    /// <summary>
    /// One track's samples from its tables: media must lie in a kept mdat; metadata samples are zeroed
    /// unless allowed; every kept video sample is read.
    /// </summary>
    private static void TableSamples(SampleScan scan, Track t, long mdatBytes)
    {
        var runs = TrackRuns(scan.Output, t, mdatBytes) ?? throw Fail();
        foreach (var (start, end, first) in runs)
        {
            if (end <= start)
                continue;
            if (t.Metadata && !scan.AllowMetadata)
            {
                scan.Metadata.Add((start, end));
                continue;
            }

            if (!scan.InsideRegion((start, end)) && (!t.Metadata || t.Video is not null))
                throw Fail();
            scan.Kept.Add((start, end));
            if (t.Video is { } video && t.SampleSizes is { } sizes)
                VideoChunk(scan, video, sizes, start, end, first);
        }
    }

    /// <summary>The samples of one chunk of a video track, from sample <paramref name="first"/> on, each read as NAL units.</summary>
    private static void VideoChunk(SampleScan scan, VideoStream video, (long Count, long Constant, int At, int Field) sizes, long start, long end, long first)
    {
        for (long at = start, i = first; at < end; i++)
        {
            var length = SampleSize(scan.Output, sizes, i);
            VideoSample(scan.Output, at, at + length, video, scan.Sizes);
            at += length;
        }
    }

    /// <summary>What a traf's tfhd says: the track, where its data starts, and the default sample size.</summary>
    private readonly record struct FragmentTrack(Track Track, long Base, long? DefaultSize);

    /// <summary>tfhd (ISO 14496-12 8.8.7): track_ID, then the fields its flags announce.</summary>
    private static FragmentTrack ReadTfhd(byte[] output, Box box, Box moof, Mp4State state)
    {
        var p = box.Start + box.Header;
        if (p + 8 > box.End)
            throw Fail();
        var flags = U32Be(output, p) & 0xFFFFFF;
        long id = U32Be(output, p + 4);

        // track_ID 0 is no track's (one without a tkhd has id 0 here).
        var track = (id != 0 ? state.Tracks.Find(t => t.Id == id) : null) ?? throw Fail();
        var q = p + 8;
        int Field(int bytes)
        {
            if (q + bytes > box.End)
                throw Fail();
            q += bytes;
            return q - bytes;
        }

        var dataBase = (flags & 0x1) != 0 ? U64Be(output, Field(8)) : moof.Start;
        if ((flags & 0x2) != 0)
            Field(4); // sample_description_index
        if ((flags & 0x8) != 0)
            Field(4); // default_sample_duration
        long? defaultSize = (flags & 0x10) != 0 ? U32Be(output, Field(4)) : state.TrexSizes.TryGetValue(id, out var trex) ? trex : null;
        return new FragmentTrack(track, dataBase, defaultSize);
    }

    /// <summary>
    /// trun (ISO 14496-12 8.8.8): samples from data_offset past the base, or right after the previous
    /// trun's. Every sample must lie inside the mdat after the moof. Returns where the next trun starts.
    /// </summary>
    private static long ReadTrun(SampleScan scan, Mp4State state, Box box, FragmentTrack f, long from, (long Start, long End)? mdat)
    {
        var output = scan.Output;
        var p = box.Start + box.Header;
        if (p + 8 > box.End)
            throw Fail();
        var flags = U32Be(output, p) & 0xFFFFFF;
        long count = U32Be(output, p + 4);
        var q = p + 8;
        var at = from;
        if ((flags & 0x1) != 0)
        {
            if (q + 4 > box.End)
                throw Fail();
            at = f.Base + unchecked((int)U32Be(output, q)); // data_offset is signed
            q += 4;
        }

        if ((flags & 0x4) != 0)
            q += 4; // first_sample_flags
        var sizeAt = (flags & 0x100) != 0 ? 4 : 0;
        var width = 4 * System.Numerics.BitOperations.PopCount(flags & 0xF00); // duration, size, flags, composition offset
        if (q > box.End || count * width > box.End - q)
            throw Fail();
        CountSamples(state, count);
        for (long i = 0; i < count; i++)
        {
            long length = (flags & 0x200) != 0 ? U32Be(output, q + (int)(i * width) + sizeAt) : f.DefaultSize ?? throw Fail();
            if (mdat is not { } m || at < m.Start || at + length > m.End)
                throw Fail();
            FragmentSample(scan, f.Track, at, at + length);
            at += length;
        }

        return at;
    }

    private static void FragmentSample(SampleScan scan, Track track, long start, long end)
    {
        if (end <= start)
            return;
        var runs = track.Metadata && !scan.AllowMetadata ? scan.Metadata : scan.Kept;
        if (runs.Count > 0 && runs[^1].End == start)
            runs[^1] = (runs[^1].Start, end);
        else
            runs.Add((start, end));
        if (track.Video is { } video)
            VideoSample(scan.Output, start, end, video, scan.Sizes);
    }

    /// <summary>A moof's trafs, whose samples must lie in <paramref name="mdat"/>, the box right after it.</summary>
    private static void FragmentSamples(SampleScan scan, Mp4State state, Box moof, (long Start, long End)? mdat)
    {
        Mp4Children(scan.Output, moof.Start + moof.Header, moof.End, traf =>
        {
            if (traf.Type != "traf")
                return;
            FragmentTrack? tfhd = null;
            long next = 0;
            Mp4Children(scan.Output, traf.Start + traf.Header, traf.End, box =>
            {
                if (box.Type == "tfhd")
                {
                    tfhd = ReadTfhd(scan.Output, box, moof, state);
                    next = tfhd.Value.Base;
                }
                else if (box.Type == "trun")
                {
                    next = ReadTrun(scan, state, box, tfhd ?? throw Fail(), next, mdat);
                }
            });
        });
    }

    /// <summary>
    /// Zeroes every byte of the kept mdats that no kept sample covers: whatever was hidden between or
    /// after the samples (a ZIP, a dashcam's GPS records), and the metadata samples.
    /// </summary>
    private static void ZeroUncovered(byte[] output, List<(long Start, long End)> regions, List<(long Start, long End)> kept)
    {
        var covered = MergeRuns(kept);
        var i = 0;
        foreach (var (s, e) in regions)
        {
            var at = s;
            while (i < covered.Count && covered[i].Start < e)
            {
                var (cs, ce) = covered[i];
                if (cs > at)
                    output.AsSpan((int)at, (int)(cs - at)).Clear();
                at = Math.Max(at, ce);
                if (ce > e)
                    break; // it runs on into the next region
                i++;
            }

            if (at < e)
                output.AsSpan((int)at, (int)(e - at)).Clear();
        }
    }

    /// <summary>
    /// Metadata samples can be zeroed when every one lies inside a kept mdat and none overlaps a kept
    /// sample (zeroing it would damage the video, keeping it would keep the GPS).
    /// </summary>
    private static bool MetadataZeroable(SampleScan scan, bool fragmented)
    {
        if (fragmented && scan.Metadata.Count > 0)
            return false; // fragment samples are not checked against each other
        var kept = MergeRuns(scan.Kept);
        return scan.Metadata.All(r =>
        {
            if (!scan.InsideRegion(r))
                return false;
            var before = LastStartingAtOrBefore(kept, r.End - 1);
            return before < 0 || kept[before].End <= r.Start;
        });
    }

    private static (List<Box> Boxes, int End) Mp4TopLevel(byte[] b)
    {
        var boxes = new List<Box>();
        var pos = 0;
        while (pos + 8 <= b.Length)
        {
            // Something that is not a known top-level box is where the file ends: cut it off.
            if (!Mp4Top.Contains(FourCc(b, pos + 4)))
                break;
            var box = ReadBox(b, pos, b.Length) ?? throw Fail();

            // ftyp and styp hold brands, and nothing else can ride in them.
            if (box.Type is "ftyp" or "styp" && box.End - box.Start - box.Header > MaxBrandsPayload)
                throw Fail();
            boxes.Add(box);
            pos = box.End;
        }

        if (boxes.Count == 0 || boxes[0].Type != "ftyp" || !boxes.Any(x => x.Type == "moov"))
            throw Fail();
        return (boxes, pos);
    }

    /// <summary>An mdat is kept when a chunk offset points into it, or when it follows a fragment's moof; others become free.</summary>
    private static List<(long Start, long End)> KeptMdats(byte[] output, List<Box> boxes, List<long> offsets)
    {
        offsets.Sort();
        var regions = new List<(long Start, long End)>();
        for (var i = 0; i < boxes.Count; i++)
        {
            var box = boxes[i];
            if (box.Type != "mdat")
                continue;
            var data = box.Start + box.Header;
            int lo = 0, hi = offsets.Count;
            while (lo < hi)
            {
                var mid = (lo + hi) >>> 1;
                if (offsets[mid] < data)
                    lo = mid + 1;
                else
                    hi = mid;
            }

            var referenced = (i > 0 && boxes[i - 1].Type == "moof") || (lo < offsets.Count && offsets[lo] < box.End);
            if (referenced)
                regions.Add((data, box.End));
            else
                Neutralise(output, box, true);
        }

        return regions;
    }

    /// <summary>A video track must say how big it is, in tkhd and in its sample entry (what decoders use), and be H.264 or HEVC.</summary>
    private static VideoStream VideoTrack(byte[] output, Track t, Sizes sizes)
    {
        if (t.Tkhd is not { W: > 0, H: > 0 } || t.Entries.Count == 0)
            throw Fail();
        foreach (var e in t.Entries)
        {
            if (e.W == 0 || e.H == 0)
                throw Fail();
            if (!Mp4VisualEntries.Contains(e.Type))
                sizes.Add(e.W, e.H);
        }

        return VideoStreamOf(output, t.Entries, sizes);
    }

    /// <summary>
    /// A vide track's stream; for any other track, the stream its picture sample entries describe, if
    /// any: a decoder takes the codec from the entry, whatever the handler (ffmpeg makes any non-audio
    /// track with an avc1 entry a video stream), so those are checked the same.
    /// </summary>
    private static VideoStream? TrackVideo(byte[] output, Track t, Sizes sizes)
    {
        if (t.Handler == "vide")
            return VideoTrack(output, t, sizes);
        var pictures = t.Entries.Where(e => Mp4VisualEntries.Contains(e.Type)).ToList();
        return pictures.Count > 0 ? VideoStreamOf(output, pictures, sizes) : null;
    }

    /// <summary>Sizes from tkhd and every picture sample entry; a video track must state both, and its stream is checked.</summary>
    private static void Mp4Tracks(byte[] output, List<Track> tracks, Sizes sizes)
    {
        var videoTracks = 0;
        foreach (var t in tracks)
        {
            t.Metadata = Mp4MetadataHandlers.Contains(t.Handler) || t.Entries.Any(e => Mp4MetadataEntries.Contains(e.Type));
            if (t.Tkhd is { W: > 0, H: > 0 } tkhd)
                sizes.Add(tkhd);

            // Every picture sample entry is checked, whatever the track's handler says.
            foreach (var e in t.Entries)
            {
                if (Mp4VisualEntries.Contains(e.Type) && e.W > 0 && e.H > 0)
                    sizes.Add(e.W, e.H);
            }

            if (t.Handler == "vide")
                videoTracks++;
            t.Video = TrackVideo(output, t, sizes);
        }

        if (videoTracks == 0)
            throw new NoVideoException();
    }

    private static Parsed ParseMp4(byte[] b, bool allowMetadataTracks, long maxSamples)
    {
        var (boxes, end) = Mp4TopLevel(b);
        var output = b.AsSpan(0, end).ToArray();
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

        var regions = KeptMdats(output, boxes, state.Offsets);
        var sizes = new Sizes();
        Mp4Tracks(output, state.Tracks, sizes);
        var scan = new SampleScan { Output = output, Sizes = sizes, Regions = regions, AllowMetadata = allowMetadataTracks };
        var mdatBytes = regions.Sum(r => r.End - r.Start);
        foreach (var t in state.Tracks)
            TableSamples(scan, t, mdatBytes);
        for (var i = 0; i < boxes.Count; i++)
        {
            if (boxes[i].Type != "moof")
                continue;
            (long, long)? mdat = i + 1 < boxes.Count && boxes[i + 1].Type == "mdat" ? (boxes[i + 1].Start + boxes[i + 1].Header, boxes[i + 1].End) : null;
            FragmentSamples(scan, state, boxes[i], mdat);
        }

        // GPS and sensor readings live in the metadata tracks' samples: zero them, or refuse the file.
        var hasMetadata = state.Tracks.Any(t => t.Metadata);
        var fragmented = boxes.Any(x => x.Type == "moof");
        var metadataTrack = hasMetadata && !allowMetadataTracks && !MetadataZeroable(scan, fragmented);
        if (!metadataTrack)
            ZeroUncovered(output, regions, scan.Kept);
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
