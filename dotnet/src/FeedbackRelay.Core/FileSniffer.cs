namespace FeedbackRelay;

/// <summary>The file kinds a report may carry.</summary>
public enum FileKind
{
    /// <summary>PNG picture.</summary>
    Png,
    /// <summary>JPEG picture.</summary>
    Jpeg,
    /// <summary>GIF picture.</summary>
    Gif,
    /// <summary>WebP picture.</summary>
    Webp,
    /// <summary>WebM video.</summary>
    Webm,
    /// <summary>ISO base media video (MP4, QuickTime).</summary>
    Mp4,
}

/// <summary>
/// Tells a file's type from its leading bytes. The declared Content-Type and the file name are
/// whatever the sender says, so neither is ever consulted.
/// </summary>
public static class FileSniffer
{
    private static ReadOnlySpan<byte> Png => [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    private static ReadOnlySpan<byte> Jpeg => [0xFF, 0xD8, 0xFF];
    private static ReadOnlySpan<byte> Ebml => [0x1A, 0x45, 0xDF, 0xA3];

    /// <summary>ISO base media major brands that are video. HEIC/AVIF pictures and M4A audio are not.</summary>
    private static readonly HashSet<string> VideoBrands =
        ["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "qt  ", "M4V ", "dash", "3gp4", "3gp5", "MSNV"];

    /// <summary>The kind of file these bytes start, or null when it is none of the accepted kinds.</summary>
    public static FileKind? Sniff(ReadOnlySpan<byte> head)
    {
        if (head.StartsWith(Png))
            return FileKind.Png;
        if (head.StartsWith(Jpeg))
            return FileKind.Jpeg;
        if (head.StartsWith("GIF87a"u8) || head.StartsWith("GIF89a"u8))
            return FileKind.Gif;
        if (head.Length >= 12 && head.StartsWith("RIFF"u8) && head.Slice(8, 4).SequenceEqual("WEBP"u8))
            return FileKind.Webp;
        // WebM is Matroska with DocType "webm"; plain Matroska (.mkv) is refused.
        if (head.StartsWith(Ebml) && head[..Math.Min(head.Length, 64)].IndexOf("webm"u8) >= 0)
            return FileKind.Webm;
        if (head.Length >= 12 && head.Slice(4, 4).SequenceEqual("ftyp"u8)
            && VideoBrands.Contains(System.Text.Encoding.Latin1.GetString(head.Slice(8, 4))))
            return FileKind.Mp4;
        return null;
    }

    /// <summary>The MIME type stored and sent for a kind.</summary>
    public static string ContentType(FileKind kind) => kind switch
    {
        FileKind.Png => "image/png",
        FileKind.Jpeg => "image/jpeg",
        FileKind.Gif => "image/gif",
        FileKind.Webp => "image/webp",
        FileKind.Webm => "video/webm",
        FileKind.Mp4 => "video/mp4",
        _ => throw new ArgumentOutOfRangeException(nameof(kind), kind, null),
    };

    /// <summary>The extension used in stored names ("jpg" for JPEG).</summary>
    public static string Extension(FileKind kind) => kind switch
    {
        FileKind.Jpeg => "jpg",
        _ => kind.ToString().ToLowerInvariant(),
    };

    /// <summary>Whether the kind is a video (one per report).</summary>
    public static bool IsVideo(FileKind kind) => kind is FileKind.Webm or FileKind.Mp4;
}
