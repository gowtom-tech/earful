using System.Buffers.Binary;
using System.Text;

namespace Earful.Tests;

/// <summary>
/// The security review's heap blow-up inputs (packages/test-support/src/corpus.ts manyParts): 3 MiB
/// pictures made of the smallest parts a parser keeps. Allocation must stay a small multiple of the
/// input, never a list entry per part.
/// </summary>
public class ManyPartsTests
{
    private const int MiB = 1024 * 1024;

    private static byte[] Repeat(byte[] unit, int count)
    {
        var output = new byte[unit.Length * count];
        for (var i = 0; i < count; i++)
            unit.CopyTo(output, i * unit.Length);
        return output;
    }

    private static byte[] Chunk(string type, byte[] data)
    {
        var typeBytes = Encoding.ASCII.GetBytes(type);
        var output = new byte[12 + data.Length];
        BinaryPrimitives.WriteUInt32BigEndian(output, (uint)data.Length);
        typeBytes.CopyTo(output, 4);
        data.CopyTo(output, 8);
        return output; // CRC left zero: the sanitizer does not check it
    }

    internal static byte[] ManyParts(FileKind kind, int bytes)
    {
        switch (kind)
        {
            case FileKind.Jpeg:
                return [0xFF, 0xD8, 0xFF, 0xC0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, .. Repeat([0xFF, 0xD0], bytes / 2), 0xFF, 0xDA, 0, 8, 1, 1, 0, 0, 0x3F, 0, 0x12, 0x34, 0xFF, 0xD9];
            case FileKind.Gif:
                // Valid GCE (8 bytes: intro + label + size + 4 data bytes + terminator).
                return [.. "GIF89a"u8, 1, 0, 1, 0, 0, 0, 0, .. Repeat([0x21, 0xF9, 0x04, 0, 0, 0, 0, 0], bytes / 8), 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3B];
            case FileKind.Png:
                {
                    // IDAT (kept) and tEXt (dropped) alternate, each empty: the kept parts are never adjacent.
                    byte[] ihdr = [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0];
                    byte[] pair = [.. Chunk("IDAT", []), .. Chunk("tEXt", [])];
                    return [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, .. Chunk("IHDR", ihdr), .. Chunk("IDAT", [0x78, 0x9C, 0x63, 0x60, 0x60, 0x60, 0, 0, 0, 4, 0, 1]), .. Repeat(pair, bytes / 24), .. Chunk("IEND", [])];
                }

            default:
                {
                    byte[] vp8x = [.. "VP8X"u8, 10, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0];
                    byte[] vp8l = [.. "VP8L"u8, 5, 0, 0, 0, 0x2F, 0, 0, 0, 0, 0];
                    byte[] body = [.. "WEBP"u8, .. vp8x, .. Repeat([.. "ALPH"u8, 0, 0, 0, 0], bytes / 8), .. vp8l];
                    var head = new byte[8];
                    "RIFF"u8.CopyTo(head);
                    BinaryPrimitives.WriteUInt32LittleEndian(head.AsSpan(4), (uint)body.Length);
                    return [.. head, .. body];
                }
        }
    }

    [Theory]
    [InlineData(FileKind.Jpeg)]
    [InlineData(FileKind.Gif)]
    [InlineData(FileKind.Webp)]
    [InlineData(FileKind.Png)]
    public void A_3_MiB_picture_of_tiny_parts_allocates_a_small_multiple_of_its_size(FileKind kind)
    {
        var bytes = ManyParts(kind, 3 * MiB);
        var before = GC.GetAllocatedBytesForCurrentThread();
        var outcome = StructuralSanitizer.Sanitize(kind, bytes, FeedbackLimits.Default);
        var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
        Assert.Null(outcome.Error);
        Assert.True(allocated < 8L * bytes.Length, $"allocated {allocated / MiB} MiB for {bytes.Length / MiB} MiB");

        // Time: the fastest of three runs, so a busy machine does not fail it but a slow parser does.
        var fastest = long.MaxValue;
        for (var run = 0; run < 3; run++)
        {
            var clock = System.Diagnostics.Stopwatch.StartNew();
            StructuralSanitizer.Sanitize(kind, bytes, FeedbackLimits.Default);
            fastest = Math.Min(fastest, clock.ElapsedMilliseconds);
        }
        Assert.True(fastest < 2000, $"fastest of three runs took {fastest} ms");
    }
}
