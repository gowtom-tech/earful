using System.Globalization;

namespace Earful;

/// <summary>Limits a server enforces. The defaults are contract v1's (contract/limits.json).</summary>
public sealed record FeedbackLimits
{
    private const long MiB = 1024 * 1024;

    /// <summary>Characters (UTF-16 code units) in the trimmed message.</summary>
    public int MaxMessageLength { get; init; } = 2000;

    /// <summary>Longest reply address accepted.</summary>
    public int MaxEmailLength { get; init; } = 320;

    /// <summary>Longer page paths are cut, not refused.</summary>
    public int MaxPageLength { get; init; } = 200;

    /// <summary>Files per report.</summary>
    public int MaxFiles { get; init; } = 3;

    /// <summary>Bytes per picture.</summary>
    public long MaxImageBytes { get; init; } = 3 * MiB;

    /// <summary>Bytes for the one video.</summary>
    public long MaxVideoBytes { get; init; } = 8 * MiB;

    /// <summary>Bytes of all files together; keeps a report under Discord's 10 MiB per message.</summary>
    public long MaxTotalFileBytes { get; init; } = (9 * MiB) + (512 * 1024);

    /// <summary>The whole request body, files and framing included. Over it: 413.</summary>
    public long MaxRequestBytes { get; init; } = 10 * MiB;

    /// <summary>Widest or tallest picture or video frame, in pixels, read from the file's headers.</summary>
    public int MaxDimension { get; init; } = 10_000;

    /// <summary>Most pixels in one picture or video frame (width x height), read from the headers.</summary>
    public long MaxPixels { get; init; } = 40_000_000;

    /// <summary>Most frames in an animated picture (GIF, APNG, animated WebP).</summary>
    public int MaxFrames { get; init; } = 1000;

    /// <summary>Most pixels an animation decodes in all: frames x canvas width x canvas height.</summary>
    public long MaxAnimationPixels { get; init; } = 200_000_000;

    /// <summary>Most samples, and most chunks, an MP4's sample tables may declare, all tracks together.</summary>
    public long MaxVideoSamples { get; init; } = 1_000_000;

    /// <summary>Allowed categories. Anything else becomes the last one.</summary>
    public IReadOnlyList<string> Categories { get; init; } = ["bug", "idea", "other"];

    /// <summary>Contract v1 defaults.</summary>
    public static FeedbackLimits Default { get; } = new();

    /// <summary>Bytes as megabytes for people: one decimal, a trailing ".0" dropped (3, 9.5).</summary>
    public static string FormatMB(long bytes)
    {
        var rounded = Math.Round(bytes / (double)MiB * 10, MidpointRounding.AwayFromZero) / 10;
        return rounded == Math.Floor(rounded)
            ? rounded.ToString("0", CultureInfo.InvariantCulture)
            : rounded.ToString("0.0", CultureInfo.InvariantCulture);
    }

    /// <summary>Pixels as megapixels for people: one decimal, a trailing ".0" dropped (40, 12.5).</summary>
    public static string FormatMegapixels(long pixels)
    {
        var rounded = Math.Round(pixels / 1_000_000.0 * 10, MidpointRounding.AwayFromZero) / 10;
        return rounded == Math.Floor(rounded)
            ? rounded.ToString("0", CultureInfo.InvariantCulture)
            : rounded.ToString("0.0", CultureInfo.InvariantCulture);
    }
}
