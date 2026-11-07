namespace FeedbackRelay;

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
