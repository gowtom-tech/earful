using Microsoft.Extensions.Logging;

namespace Earful;

/// <summary>
/// How attachments are handled. Safe by default: every file is cut to its format's end, stripped of
/// metadata and checked against the dimension limits, then passed through any sanitizers and the
/// scanner. Settings named <c>Dangerously*</c> weaken that, and log an error at startup saying how
/// (docs/attachment-security.md).
/// </summary>
public sealed class AttachmentOptions
{
    /// <summary>Accept one video per report. Default true.</summary>
    public bool AllowVideo { get; set; } = true;

    /// <summary>Time limit for one scan. Default 30 s.</summary>
    public TimeSpan ScanTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Store and forward files exactly as uploaded: EXIF, GPS and appended payloads intact.</summary>
    public bool DangerouslyKeepOriginalFiles { get; set; }

    /// <summary>Do not refuse files declaring huge dimensions or too many frames (decompression bombs).</summary>
    public bool DangerouslySkipDimensionLimits { get; set; }

    /// <summary>Keep and forward a file when the scanner fails or times out, instead of withholding it.</summary>
    public bool DangerouslyFailOpenOnScanError { get; set; }

    /// <summary>Keep the samples of video timed-metadata tracks (GoPro GPMF, Android camm, QuickTime mebx) instead of zeroing them: their GPS stays.</summary>
    public bool DangerouslyAllowMetadataTracks { get; set; }
}

/// <summary>The startup errors for each dangerous setting: what it turns off, and what that risks.</summary>
public static class AttachmentWarnings
{
    /// <summary>Logged when <see cref="AttachmentOptions.DangerouslyKeepOriginalFiles"/> is on.</summary>
    public const string KeepOriginalFiles =
        "earful: DANGER dangerouslyKeepOriginalFiles is on. Attachments are stored and forwarded exactly as uploaded: EXIF and GPS location, XMP, comments and any payload appended after the picture (polyglots) reach your storage, your chat and everyone who opens them. See docs/attachment-security.md.";

    /// <summary>Logged when <see cref="AttachmentOptions.DangerouslySkipDimensionLimits"/> is on.</summary>
    public const string SkipDimensionLimits =
        "earful: DANGER dangerouslySkipDimensionLimits is on. Pictures and videos declaring huge dimensions or thousands of frames are accepted, so a few kilobytes can make whatever decodes them (thumbnailers, chat clients, browsers) run out of memory. See docs/attachment-security.md.";

    /// <summary>Logged when <see cref="AttachmentOptions.DangerouslyAllowMetadataTracks"/> is on.</summary>
    public const string AllowMetadataTracks =
        "earful: DANGER dangerouslyAllowMetadataTracks is on. The samples of video timed-metadata tracks (GoPro GPMF, Android camm, QuickTime mebx) are kept instead of zeroed, so the GPS positions and sensor readings in them reach your storage and your chat. See docs/attachment-security.md.";

    /// <summary>Logged when <see cref="AttachmentOptions.DangerouslyFailOpenOnScanError"/> is on.</summary>
    public const string FailOpenOnScanError =
        "earful: DANGER dangerouslyFailOpenOnScanError is on. When the virus scanner fails or times out, files are stored and forwarded unscanned. See docs/attachment-security.md.";
}

/// <summary>Headers for serving a stored attachment from your own app (a triage page, an admin download).</summary>
public static partial class AttachmentHeaders
{
    /// <summary>
    /// The type Earful decided from the bytes, never sniffed by the browser, always downloaded rather
    /// than rendered on your origin, and never cached by shared caches.
    /// </summary>
    public static IReadOnlyDictionary<string, string> For(StoredFile file)
    {
        ArgumentNullException.ThrowIfNull(file);
        var name = UnsafeNameCharacters().Replace(file.Key.Split('/')[^1], "");
        return new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["Content-Type"] = file.ContentType,
            ["Content-Length"] = file.Size.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["Content-Disposition"] = $"attachment; filename=\"{(name.Length > 0 ? name : "attachment")}\"",
            ["X-Content-Type-Options"] = "nosniff",
            ["Content-Security-Policy"] = "default-src 'none'; sandbox",
            ["Cache-Control"] = "private, no-store",
        };
    }

    [System.Text.RegularExpressions.GeneratedRegex(@"[^A-Za-z0-9_.-]", System.Text.RegularExpressions.RegexOptions.CultureInvariant)]
    private static partial System.Text.RegularExpressions.Regex UnsafeNameCharacters();
}

/// <summary>How many files were withheld, by reason.</summary>
internal readonly record struct Withheld(int Scan, int Sanitize)
{
    private static string Files(int n) => n == 1 ? "1 file" : $"{n} files";

    /// <summary>"1 file withheld (failed scan)", or null when nothing was withheld.</summary>
    public string? Note()
    {
        var parts = new List<string>(2);
        if (Scan > 0)
            parts.Add($"{Files(Scan)} withheld (failed scan)");
        if (Sanitize > 0)
            parts.Add($"{Files(Sanitize)} withheld (could not be sanitized)");
        return parts.Count > 0 ? string.Join("; ", parts) : null;
    }
}

#pragma warning disable EARFUL001 // because: the pipeline is what runs the experimental sanitizers and scanner
/// <summary>The configured sanitizers, then the scanner. Files that fail either are withheld.</summary>
internal sealed class AttachmentPipeline
{
    private readonly AttachmentOptions _options;
    private readonly IReadOnlyList<IFileSanitizer> _sanitizers;
    private readonly IFileScanner? _scanner;
    private readonly FeedbackLimits _limits;
    private readonly ILogger _logger;

    public AttachmentPipeline(AttachmentOptions options, IEnumerable<IFileSanitizer> sanitizers, IFileScanner? scanner, FeedbackLimits limits, ILogger logger)
    {
        _options = options;
        _sanitizers = [.. sanitizers];
        _scanner = scanner;
        _limits = limits;
        _logger = logger;
        if (options.DangerouslyKeepOriginalFiles && _sanitizers.Count > 0)
            throw new InvalidOperationException("earful: dangerouslyKeepOriginalFiles keeps files as uploaded, so the configured sanitizers would never run. Remove one of them.");
        if (options.DangerouslySkipDimensionLimits && _sanitizers.Count > 0)
        {
            throw new InvalidOperationException(
                "earful: sanitizers decode files, and the dimension limits are what protect the decoder from decompression bombs. Remove dangerouslySkipDimensionLimits or the sanitizers.");
        }

        if (options.DangerouslyFailOpenOnScanError && scanner is null)
            throw new InvalidOperationException("earful: dangerouslyFailOpenOnScanError needs a scanner; none is configured.");
        if (options.DangerouslyKeepOriginalFiles)
            Log.Danger(logger, AttachmentWarnings.KeepOriginalFiles);
        if (options.DangerouslySkipDimensionLimits)
            Log.Danger(logger, AttachmentWarnings.SkipDimensionLimits);
        if (options.DangerouslyFailOpenOnScanError)
            Log.Danger(logger, AttachmentWarnings.FailOpenOnScanError);
        if (options.DangerouslyAllowMetadataTracks)
            Log.Danger(logger, AttachmentWarnings.AllowMetadataTracks);
    }

    public async Task<(IReadOnlyList<AcceptedFile> Kept, Withheld Withheld)> ProcessAsync(
        IReadOnlyList<AcceptedFile> files, Guid reportId, CancellationToken cancellationToken)
    {
        var kept = new List<AcceptedFile>(files.Count);
        int scan = 0, sanitize = 0;
        foreach (var original in files)
        {
            AcceptedFile? file = original;
            foreach (var sanitizer in _options.DangerouslyKeepOriginalFiles ? [] : _sanitizers)
            {
                try
                {
                    var output = await sanitizer.SanitizeAsync(file, new SanitizeContext(_limits), cancellationToken).ConfigureAwait(false);
                    var kind = FileSniffer.Sniff(output.Bytes);
                    if (kind != original.Kind)
                        throw new InvalidOperationException($"returned a {kind?.ToString() ?? "unknown"} file for a {original.Kind}");
                    file = original with { Bytes = output.Bytes };
                }
                catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
                {
                    Log.SanitizerFailed(_logger, ex, sanitizer.Name, reportId, original.Index);
                    sanitize++;
                    file = null;
                    break;
                }
            }

            if (file is null)
                continue;
            var verdict = await ScanAsync(file, cancellationToken).ConfigureAwait(false);
            if (verdict.Status == ScanStatus.Infected)
            {
                Log.Infected(_logger, _scanner?.Name, verdict.Detail ?? "malware", reportId, file.Index);
                scan++;
                continue;
            }

            if (verdict.Status == ScanStatus.Error)
            {
                Log.ScanFailed(_logger, reportId, file.Index, _options.DangerouslyFailOpenOnScanError ? "keeping the file unscanned (dangerouslyFailOpenOnScanError)" : "withholding the file", verdict.Detail);
                if (!_options.DangerouslyFailOpenOnScanError)
                {
                    scan++;
                    continue;
                }
            }

            kept.Add(file);
        }

        return (kept, new Withheld(scan, sanitize));
    }

    private async Task<ScanVerdict> ScanAsync(AcceptedFile file, CancellationToken cancellationToken)
    {
        if (_scanner is null)
            return ScanVerdict.Clean;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(_options.ScanTimeout);
        try
        {
            return await _scanner.ScanAsync(file, timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            return new ScanVerdict(ScanStatus.Error, ex.Message);
        }
    }
}
#pragma warning restore EARFUL001

/// <summary>Source-generated log messages.</summary>
internal static partial class Log
{
    [LoggerMessage(Level = LogLevel.Error, Message = "{Message}")]
    public static partial void Danger(ILogger logger, string message);

    [LoggerMessage(Level = LogLevel.Error, Message = "earful: sanitizer \"{Sanitizer}\" failed; withholding the file ({ReportId}, file {Index})")]
    public static partial void SanitizerFailed(ILogger logger, Exception exception, string sanitizer, Guid reportId, int index);

    [LoggerMessage(Level = LogLevel.Error, Message = "earful: scanner \"{Scanner}\" found {Signature}; withholding the file ({ReportId}, file {Index})")]
    public static partial void Infected(ILogger logger, string? scanner, string signature, Guid reportId, int index);

    [LoggerMessage(Level = LogLevel.Error, Message = "earful: scan failed; {Action} ({ReportId}, file {Index}): {Reason}")]
    public static partial void ScanFailed(ILogger logger, Guid reportId, int index, string action, string? reason);
}
