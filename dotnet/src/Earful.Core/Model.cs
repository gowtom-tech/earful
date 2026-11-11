namespace Earful;

/// <summary>The triage states a report can be in.</summary>
public static class FeedbackStatus
{
    /// <summary>Not looked at yet (every report starts here).</summary>
    public const string New = "new";

    /// <summary>Someone (a person or an agent) is working on it. Still open.</summary>
    public const string InProgress = "in_progress";

    /// <summary>Acted on.</summary>
    public const string Addressed = "addressed";

    /// <summary>Looked at and judged not worth doing. Owners may revisit it and reopen it.</summary>
    public const string Declined = "declined";

    /// <summary>Looked at, nothing to do (spam, a duplicate).</summary>
    public const string Dismissed = "dismissed";

    /// <summary>Every status, in workflow order.</summary>
    public static IReadOnlyList<string> All { get; } = [New, InProgress, Addressed, Declined, Dismissed];

    /// <summary>Whether <paramref name="status"/> is one of <see cref="All"/>.</summary>
    public static bool IsValid(string? status) => status is New or InProgress or Addressed or Declined or Dismissed;

    /// <summary>
    /// Whether the report is still open: <see cref="New"/> or <see cref="InProgress"/>. Open reports
    /// have no resolution time; every other status sets it.
    /// </summary>
    public static bool IsOpen(string? status) => status is New or InProgress;
}

/// <summary>A file kept in private storage, as recorded on the report.</summary>
/// <param name="Key">Where the file store put it, e.g. "{id}/1.png". Server-chosen, never the visitor's name.</param>
/// <param name="ContentType">The MIME type decided from the bytes.</param>
/// <param name="Size">Bytes.</param>
public sealed record StoredFile(string Key, string ContentType, long Size);

/// <summary>One report: the record. Notifications are only pings about it.</summary>
public sealed record FeedbackReport
{
    /// <summary>A random UUID, chosen by the server.</summary>
    public required Guid Id { get; init; }

    /// <summary>One of the configured categories.</summary>
    public required string Category { get; init; }

    /// <summary>The visitor's words, trimmed.</summary>
    public required string Message { get; init; }

    /// <summary>Optional reply address. Stored here, never given to a notifier.</summary>
    public string? ContactEmail { get; init; }

    /// <summary>The path the visitor was on, without query or fragment.</summary>
    public string? Page { get; init; }

    /// <summary>The host's own user id, when the host supplies one. Never from the client.</summary>
    public string? ReporterId { get; init; }

    /// <summary>Only stored when the host turns it on.</summary>
    public string? UserAgent { get; init; }

    /// <summary>Screenshots or a recording in private storage (none for most reports).</summary>
    public IReadOnlyList<StoredFile> Files { get; init; } = [];

    /// <summary><see cref="FeedbackStatus"/>.</summary>
    public string Status { get; init; } = FeedbackStatus.New;

    /// <summary>When the server received it.</summary>
    public required DateTimeOffset CreatedAt { get; init; }

    /// <summary>When it was triaged.</summary>
    public DateTimeOffset? ResolvedAt { get; init; }

    /// <summary>Free-text triage note.</summary>
    public string? Resolution { get; init; }
}

/// <summary>A file that passed validation, with its type decided from its bytes.</summary>
/// <param name="Index">Zero-based position among the request's <c>files</c> parts.</param>
/// <param name="Kind">What the bytes are.</param>
/// <param name="Bytes">The content.</param>
public sealed record AcceptedFile(int Index, FileKind Kind, byte[] Bytes)
{
    /// <summary>The MIME type for <see cref="Kind"/>.</summary>
    public string ContentType => FileSniffer.ContentType(Kind);

    /// <summary>"png", "jpg", "webm"...</summary>
    public string Extension => FileSniffer.Extension(Kind);

    /// <summary>Whether this is a picture.</summary>
    public bool IsImage => !FileSniffer.IsVideo(Kind);
}

/// <summary>A file riding along with a notification: our own name ("1.png"), never the visitor's.</summary>
/// <param name="Name">"1.png", "2.webm".</param>
/// <param name="ContentType">The MIME type.</param>
/// <param name="Bytes">The content.</param>
/// <param name="IsImage">Whether chat services can show it inline.</param>
public sealed record NotificationFile(string Name, string ContentType, byte[] Bytes, bool IsImage);

/// <summary>
/// What a notifier is told about a report. There is deliberately no reply-email property: a
/// notifier cannot leak what it never receives.
/// </summary>
public sealed record FeedbackNotification
{
    /// <summary>The report's id.</summary>
    public required Guid ReportId { get; init; }

    /// <summary>The first 8 hex characters of the id: what people quote.</summary>
    public string ShortRef => ReportId.ToString("N")[..8];

    /// <summary>e.g. "Acme feedback: bug".</summary>
    public required string Title { get; init; }

    /// <summary>The report's category.</summary>
    public required string Category { get; init; }

    /// <summary>Visitor text. Notifiers must never put it where the chat service acts on mentions.</summary>
    public required string Message { get; init; }

    /// <summary>The page path, if any.</summary>
    public string? Page { get; init; }

    /// <summary>True when the visitor left a reply email (which stays in the database).</summary>
    public bool ReplyPossible { get; init; }

    /// <summary>A host-supplied display name for the reporter, e.g. a username. Not stored.</summary>
    public string? ReporterLabel { get; init; }

    /// <summary>When the report was received.</summary>
    public required DateTimeOffset CreatedAt { get; init; }

    /// <summary>The files, in order.</summary>
    public IReadOnlyList<NotificationFile> Files { get; init; } = [];

    /// <summary>"1 picture, 1 video", or why files are missing ("2 could not be stored; shown here only").</summary>
    public string? FilesNote { get; init; }
}

/// <summary>Who sent the report, as the host knows it. Never taken from the request body.</summary>
public sealed record SubmissionContext
{
    /// <summary>The host's own user id, stored on the report (for account deletion).</summary>
    public string? ReporterId { get; init; }

    /// <summary>A display name for notifications. Not stored.</summary>
    public string? ReporterLabel { get; init; }

    /// <summary>Stored only when given (the endpoint passes it only with StoreUserAgent).</summary>
    public string? UserAgent { get; init; }

    /// <summary>The visitor's IP address, forwarded to the challenge verifier.</summary>
    public string? RemoteIp { get; init; }
}
