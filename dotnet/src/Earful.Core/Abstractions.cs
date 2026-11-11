using System.Diagnostics.CodeAnalysis;

namespace Earful;

/// <summary>Keeps reports. <see cref="SaveAsync"/> must throw if the report was not stored: nothing is notified then.</summary>
public interface IFeedbackStore
{
    /// <summary>Stores a new report.</summary>
    Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default);
}

/// <summary>Optional extras for reading and triaging reports, and for honouring account deletion.</summary>
public interface ITriageStore : IFeedbackStore
{
    /// <summary>Newest first.</summary>
    Task<IReadOnlyList<FeedbackReport>> ListAsync(string? status = null, int limit = 50, CancellationToken cancellationToken = default);

    /// <summary>By full id or a unique prefix (the short ref in notifications). Null when none or ambiguous.</summary>
    Task<FeedbackReport?> FindAsync(string idOrPrefix, CancellationToken cancellationToken = default);

    /// <summary>Sets the triage state; false when there is no such report.</summary>
    Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default);

    /// <summary>
    /// For account deletion: keeps the reports but removes the reporter id, reply email, user agent
    /// and file list. Returns how many reports changed and their file keys, so the caller can
    /// delete the files too. Triage fields are kept.
    /// </summary>
    Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default);
}

/// <summary>What <see cref="ITriageStore.AnonymizeReporterAsync"/> changed.</summary>
/// <param name="Reports">Reports anonymised.</param>
/// <param name="FileKeys">Keys of the files those reports listed.</param>
public sealed record AnonymizeResult(int Reports, IReadOnlyList<string> FileKeys);

/// <summary>Keeps a report's files privately.</summary>
public interface IFileStore
{
    /// <summary>
    /// Stores every file under the report's id and returns what was stored, in order. Throwing is
    /// allowed: the report is then kept without its files and the notification says so.
    /// </summary>
    Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default);

    /// <summary>Reads a stored file back (triage tools); null when missing. Optional.</summary>
    Task<byte[]?> ReadAsync(string key, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException($"{GetType().Name} cannot read files back.");

    /// <summary>Deletes stored files (account deletion). Optional.</summary>
    Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException($"{GetType().Name} cannot delete files.");
}

/// <summary>Sends a ping somewhere. Should not throw; if it does, the error is logged and ignored.</summary>
public interface INotifier
{
    /// <summary>For logs, e.g. "discord".</summary>
    string Name { get; }

    /// <summary>Sends one notification.</summary>
    Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default);
}

/// <summary>Delivers a notification to every notifier. Never throws.</summary>
public delegate Task DeliverNotification(FeedbackNotification notification, CancellationToken cancellationToken);

/// <summary>
/// Decides when notifications are delivered. The report is already stored when this is called, so
/// a dispatcher may delay or drop a notification, but must never fail the request.
/// </summary>
public interface IFeedbackDispatcher
{
    /// <summary>Hands over one notification.</summary>
    ValueTask DispatchAsync(FeedbackNotification notification, DeliverNotification deliver, CancellationToken cancellationToken = default);
}

/// <summary>Verifies a human challenge (e.g. Cloudflare Turnstile). Called after validation.</summary>
public interface IFeedbackChallengeVerifier
{
    /// <summary>Verifies the challenge token.</summary>
    /// <param name="token">The challenge token provided by the client.</param>
    /// <param name="remoteIp">The visitor's IP address (may be null).</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>True when the check passed.</returns>
    Task<bool> VerifyAsync(string token, string? remoteIp, CancellationToken cancellationToken = default);
}

/// <summary>Decides whether a request may go ahead.</summary>
public interface IFeedbackRateLimiter
{
    /// <summary>Takes one token for <paramref name="key"/>.</summary>
    ValueTask<RateLimitDecision> TakeAsync(string key, CancellationToken cancellationToken = default);
}

/// <summary>The answer of a rate limiter.</summary>
/// <param name="Allowed">Whether the request may go ahead.</param>
/// <param name="RetryAfterSeconds">When refused, whole seconds until it is worth trying again.</param>
public readonly record struct RateLimitDecision(bool Allowed, int RetryAfterSeconds = 0)
{
    /// <summary>Go ahead.</summary>
    public static RateLimitDecision Allow { get; } = new(true);
}

/// <summary>What an <see cref="IFileSanitizer"/> is told besides the file.</summary>
/// <param name="Limits">The limits in force; they were already checked against the file's headers.</param>
public sealed record SanitizeContext(FeedbackLimits Limits);

/// <summary>
/// Rewrites a file after the built-in structural sanitizer, e.g. by decoding and re-encoding it
/// (Earful.SkiaSharp). Must return the same kind of file. Throwing withholds the file (it is neither
/// stored nor forwarded); the report is kept and the notification says so.
/// </summary>
[Experimental(EarfulDiagnostics.ExperimentalAttachments)]
public interface IFileSanitizer
{
    /// <summary>For logs, e.g. "skiasharp".</summary>
    string Name { get; }

    /// <summary>Returns the file to keep instead of <paramref name="file"/>.</summary>
    Task<AcceptedFile> SanitizeAsync(AcceptedFile file, SanitizeContext context, CancellationToken cancellationToken = default);
}

/// <summary>A scanner's answer.</summary>
public enum ScanStatus
{
    /// <summary>Nothing found.</summary>
    Clean,

    /// <summary>Malware found.</summary>
    Infected,

    /// <summary>The scan could not be completed.</summary>
    Error,
}

/// <summary>A scanner's answer and, for infected or error, what it said.</summary>
/// <param name="Status">The outcome.</param>
/// <param name="Detail">The signature found, or why the scan failed.</param>
public sealed record ScanVerdict(ScanStatus Status, string? Detail = null)
{
    /// <summary>Nothing found.</summary>
    public static ScanVerdict Clean { get; } = new(ScanStatus.Clean);
}

/// <summary>
/// Scans each file before it is stored or forwarded, e.g. with ClamAV (Earful.ClamAV). Throwing
/// counts as <see cref="ScanStatus.Error"/>. By default an infected file or a failed scan withholds
/// the file.
/// </summary>
[Experimental(EarfulDiagnostics.ExperimentalAttachments)]
public interface IFileScanner
{
    /// <summary>For logs, e.g. "clamav".</summary>
    string Name { get; }

    /// <summary>Scans one file.</summary>
    Task<ScanVerdict> ScanAsync(AcceptedFile file, CancellationToken cancellationToken = default);
}

/// <summary>Diagnostic ids of experimental APIs (docs/versioning.md). Opt in with <c>&lt;NoWarn&gt;EARFUL001&lt;/NoWarn&gt;</c>.</summary>
public static class EarfulDiagnostics
{
    /// <summary>Attachment sanitizers, scanners and their adapters.</summary>
    public const string ExperimentalAttachments = "EARFUL001";
}
