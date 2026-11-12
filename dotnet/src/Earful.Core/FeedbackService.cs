using System.Diagnostics;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using static Earful.FeedbackValidator;

namespace Earful;

/// <summary>Settings of <see cref="FeedbackService"/>.</summary>
public class FeedbackServiceOptions
{
    /// <summary>Shown in notification titles: "Acme feedback: bug".</summary>
    public string? AppName { get; set; }

    /// <summary>The limits in force (contract defaults).</summary>
    public FeedbackLimits Limits { get; set; } = FeedbackLimits.Default;

    /// <summary>Replacements for any default message, by key (<see cref="MessageKeys"/>), e.g. translations.</summary>
    public IDictionary<string, string> Messages { get; } = new Dictionary<string, string>(StringComparer.Ordinal);

    /// <summary>How attachments are sanitized and scanned. Safe by default; see docs/attachment-security.md.</summary>
    public AttachmentOptions Attachments { get; } = new();

    /// <summary>Per-notifier time limit. Default 30 s.</summary>
    public TimeSpan NotifyTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Human-check verifier (e.g. Cloudflare Turnstile). When set, the challenge token is validated after text and file checks.</summary>
    public IFeedbackChallengeVerifier? Challenge { get; set; }
}

/// <summary>The outcome of <see cref="FeedbackService.SubmitAsync"/>.</summary>
public abstract record SubmitResult
{
    private SubmitResult()
    {
    }

    /// <summary>Stored; <paramref name="Id"/> is what the visitor can quote.</summary>
    public sealed record Accepted(Guid Id) : SubmitResult;

    /// <summary>Refused; nothing was kept.</summary>
    public sealed record Invalid(IReadOnlyDictionary<string, string[]> Errors) : SubmitResult;
}

/// <summary>
/// The pipeline, in the order the contract fixes: validate everything, store the files, store the
/// report, then notify. A failing file store loses only the files' storage (the notification
/// carries them and says so); a failing report store throws and notifies nobody.
/// </summary>
public sealed class FeedbackService
{
    // One record per report (an OpenTelemetry log event once the app exports logs): ids, category,
    // page and counts only, never the visitor's words or the reply email.
    private static readonly Action<ILogger, Guid, string, string, string?, int, bool, Exception?> ReportReceived =
        LoggerMessage.Define<Guid, string, string, string?, int, bool>(
            LogLevel.Information,
            new EventId(1001, "earful.report.received"),
            "Feedback report {ReportId} ({ShortRef}, {Category}) received on {Page} with {Files} file(s); reply possible: {ReplyPossible}");

    // A refused report's category is whatever the request said: only known ones become a metric tag,
    // so a stranger cannot mint unlimited series.
    private static readonly HashSet<string> KnownCategories = new(StringComparer.Ordinal) { "bug", "idea", "other" };

    private readonly IFeedbackStore _store;
    private readonly IFileStore? _files;
    private readonly IReadOnlyList<INotifier> _notifiers;
    private readonly IFeedbackDispatcher _dispatcher;
    private readonly FeedbackServiceOptions _options;
    private readonly IFeedbackChallengeVerifier? _challenge;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly IReadOnlyDictionary<string, string> _messages;
    private readonly AttachmentPipeline _attachments;

    /// <summary>Creates the service.</summary>
    /// <param name="store">Where reports are kept. Required: the report is the record.</param>
    /// <param name="notifiers">Who to ping. Each is independent: one failing never stops the others.</param>
    /// <param name="dispatcher">When notifications are delivered.</param>
    /// <param name="options">Settings.</param>
    /// <param name="files">Where screenshots and recordings are kept. Without one, files only reach the notifiers.</param>
    /// <param name="timeProvider">The clock.</param>
    /// <param name="logger">Where warnings go.</param>
    public FeedbackService(
        IFeedbackStore store,
        IEnumerable<INotifier> notifiers,
        IFeedbackDispatcher dispatcher,
        FeedbackServiceOptions? options = null,
        IFileStore? files = null,
        TimeProvider? timeProvider = null,
        ILogger<FeedbackService>? logger = null)
        : this(store, notifiers, dispatcher, options, files, timeProvider, logger, [], null)
    {
    }

#pragma warning disable EARFUL001 // because: this constructor is how the experimental sanitizers and scanner are given
    /// <summary>Creates the service with attachment sanitizers and a scanner.</summary>
    /// <param name="store">Where reports are kept.</param>
    /// <param name="notifiers">Who to ping.</param>
    /// <param name="dispatcher">When notifications are delivered.</param>
    /// <param name="options">Settings.</param>
    /// <param name="files">Where files are kept.</param>
    /// <param name="timeProvider">The clock.</param>
    /// <param name="logger">Where warnings go.</param>
    /// <param name="sanitizers">Run in order after the structural sanitizer, e.g. a re-encoder.</param>
    /// <param name="scanner">Scans every file; infected or unscannable files are withheld.</param>
    public FeedbackService(
        IFeedbackStore store,
        IEnumerable<INotifier> notifiers,
        IFeedbackDispatcher dispatcher,
        FeedbackServiceOptions? options,
        IFileStore? files,
        TimeProvider? timeProvider,
        ILogger<FeedbackService>? logger,
        IEnumerable<IFileSanitizer> sanitizers,
        IFileScanner? scanner)
#pragma warning restore EARFUL001
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _notifiers = [.. notifiers ?? []];
        _dispatcher = dispatcher ?? throw new ArgumentNullException(nameof(dispatcher));
        _options = options ?? new FeedbackServiceOptions();
        _challenge = _options.Challenge;
        _files = files;
        _time = timeProvider ?? TimeProvider.System;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
        _messages = new Dictionary<string, string>(_options.Messages, StringComparer.Ordinal);
        _attachments = new AttachmentPipeline(_options.Attachments, sanitizers ?? [], scanner, _options.Limits, _logger);
        if (_files is null)
            _logger.LogInformation("earful: no file store configured; attached files will only reach the notifiers");
    }

    /// <summary>The limits in force.</summary>
    public FeedbackLimits Limits => _options.Limits;

    /// <summary>A message by key, with any host override, filled in.</summary>
    public string Say(string key) => FeedbackMessages.Say(key, _options.Limits, _messages);

    /// <summary>Validates, stores and notifies. Throws only when the report itself could not be stored.</summary>
    public async Task<SubmitResult> SubmitAsync(RawSubmission raw, SubmissionContext? context = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(raw);
        context ??= new SubmissionContext();
        using var span = EarfulTelemetry.Source.StartActivity("earful.report.submit", ActivityKind.Internal);

        // 1. The honeypot: a field people never see or fill. Filled, it is a bot: it gets the usual
        // answer (so it learns nothing), and nothing is stored, notified or published.
        if (IsHoneypot(raw, span))
            return new SubmitResult.Accepted(Guid.NewGuid());

        var outcome = FeedbackValidator.Validate(raw, _options.Limits, _messages, _options.Attachments);
        if (outcome.Value is not { } checkedValue)
            return Refuse(span, raw, outcome.Errors);

        // 3. The human check, when configured: after validation, so only an otherwise acceptable
        // report costs a call to the verifier. A failing verifier counts as a refusal.
        if (_challenge is not null)
        {
            var challengeRefused = await CheckChallengeAsync(raw, checkedValue, span, context, cancellationToken).ConfigureAwait(false);
            if (challengeRefused)
                return new SubmitResult.Invalid(new Dictionary<string, string[]>(StringComparer.Ordinal) { ["challenge"] = [Say(MessageKeys.ChallengeFailed)] });
        }

        var id = Guid.NewGuid();
        var shortRef = id.ToString("N")[..8];
        SetReportTelemetry(span, checkedValue, id, shortRef);

        // Sanitizers and the scanner: a file that fails them is withheld, never stored or forwarded.
        IReadOnlyList<AcceptedFile> kept;
        Withheld withheld;
        using (var step = EarfulTelemetry.Source.StartActivity("earful.attachments.process", ActivityKind.Internal))
        {
            (kept, withheld) = await _attachments.ProcessAsync(checkedValue.Files, id, cancellationToken).ConfigureAwait(false);
            step?.SetTag("earful.attachments.kept", kept.Count);
        }

        var result = await SaveReportAsync(id, checkedValue, context, kept, span, cancellationToken).ConfigureAwait(false);
        var filesLost = result.FilesLost;
        var stored = result.Stored;
        var savedReport = result.Report;

        span?.SetTag("earful.report.outcome", "accepted");
        EarfulTelemetry.Reports.Add(1, new("earful.report.category", savedReport.Category), new("earful.report.outcome", "accepted"));
        ReportReceived(_logger, id, shortRef, savedReport.Category, savedReport.Page, stored.Count, savedReport.ContactEmail is not null, null);

        if (_notifiers.Count > 0)
            await NotifyAsync(id, checkedValue, kept, filesLost, withheld, context, cancellationToken).ConfigureAwait(false);

        return new SubmitResult.Accepted(id);
    }

    private static bool IsHoneypot(RawSubmission raw, Activity? span)
    {
        if (string.IsNullOrEmpty(TrimSpace(raw.Website)))
            return false;
        var category = raw.Category is { } c && KnownCategories.Contains(c) ? c : "unknown";
        span?.SetTag("earful.report.outcome", "spam");
        EarfulTelemetry.Reports.Add(1, new("earful.report.category", category), new("earful.report.outcome", "spam"));
        return true;
    }

    private static SubmitResult.Invalid Refuse(Activity? span, RawSubmission raw, IReadOnlyDictionary<string, string[]> errors)
    {
        var category = raw.Category is { } c && KnownCategories.Contains(c) ? c : "unknown";
        span?.SetTag("earful.report.outcome", "refused");
        EarfulTelemetry.Reports.Add(1, new("earful.report.category", category), new("earful.report.outcome", "refused"));
        return new SubmitResult.Invalid(errors);
    }

    /// <returns>True when the challenge failed and the report should be refused.</returns>
    private async Task<bool> CheckChallengeAsync(RawSubmission raw, ValidSubmission checkedValue, Activity? span, SubmissionContext context, CancellationToken cancellationToken)
    {
        var token = raw.ChallengeToken is null ? null : TrimSpace(raw.ChallengeToken);
        var verified = false;
        if (!string.IsNullOrEmpty(token))
        {
            try
            {
                verified = await _challenge!.VerifyAsync(token, context.RemoteIp, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                _logger.LogWarning(ex, "The human-check verifier failed; refusing the report");
            }
        }

        if (!verified)
        {
            span?.SetTag("earful.report.outcome", "refused");
            EarfulTelemetry.Reports.Add(1, new("earful.report.category", checkedValue.Category), new("earful.report.outcome", "refused"));
            return true;
        }
        return false;
    }

    private static void SetReportTelemetry(Activity? span, ValidSubmission checkedValue, Guid id, string shortRef)
    {
        span?.SetTag("earful.report.id", id.ToString("D"));
        span?.SetTag("earful.report.short_ref", shortRef);
        span?.SetTag("earful.report.category", checkedValue.Category);
        if (checkedValue.Page is not null)
            span?.SetTag("url.path", checkedValue.Page);
    }

    private async Task<(FeedbackReport Report, bool FilesLost, IReadOnlyList<StoredFile> Stored)> SaveReportAsync(
        Guid id, ValidSubmission checkedValue, SubmissionContext context, IReadOnlyList<AcceptedFile> kept, Activity? span, CancellationToken cancellationToken)
    {
        var valid = checkedValue with { Files = kept };
        span?.SetTag("earful.report.files", valid.Files.Count);
        IReadOnlyList<StoredFile> stored = [];
        var filesLost = false;
        if (valid.Files.Count > 0)
        {
            using var step = EarfulTelemetry.Source.StartActivity("earful.files.save", ActivityKind.Internal);
            try
            {
                stored = _files is null
                    ? throw new InvalidOperationException("No file store is configured.")
                    : await _files.SaveAsync(id, valid.Files, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                // The client went away mid-upload: no report will list what was written, so it goes.
                await RemoveFilesAsync(id, valid.Files).ConfigureAwait(false);
                throw;
            }
            catch (Exception ex)
            {
                // The report matters more than its pictures: keep it, and say in the ping what was lost.
                step?.SetStatus(ActivityStatusCode.Error, ex.Message);
                filesLost = true;
                _logger.LogWarning(ex, "Feedback files could not be stored; keeping report {ReportId} without them", id);

                // A store that failed partway may have kept some: none may outlive the report's record of them.
                await RemoveFilesAsync(id, valid.Files).ConfigureAwait(false);
            }
        }

        var userAgent = context.UserAgent;
        var report = new FeedbackReport
        {
            Id = id,
            Category = valid.Category,
            Message = valid.Message,
            ContactEmail = valid.ContactEmail,
            Page = valid.Page,
            ReporterId = context.ReporterId,
            UserAgent = string.IsNullOrEmpty(userAgent) ? null : userAgent[..Math.Min(userAgent.Length, 300)],
            Files = stored,
            CreatedAt = _time.GetUtcNow(),
        };

        // Stored first: if this throws, nobody is told about a report that was not kept, and its files go.
        using (var step = EarfulTelemetry.Source.StartActivity("earful.store.save", ActivityKind.Internal))
        {
            try
            {
                await _store.SaveAsync(report, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                step?.SetStatus(ActivityStatusCode.Error, ex.Message);
                span?.SetStatus(ActivityStatusCode.Error, "the report could not be stored");
                if (stored.Count > 0)
                    await RemoveFilesAsync(id, valid.Files).ConfigureAwait(false);
                throw;
            }
        }

        return (report, filesLost, stored);
    }

    private async Task NotifyAsync(
        Guid id, ValidSubmission checkedValue, IReadOnlyList<AcceptedFile> kept, bool filesLost, Withheld withheld, SubmissionContext context, CancellationToken cancellationToken)
    {
        var notification = new FeedbackNotification
        {
            ReportId = id,
            Title = $"{(string.IsNullOrEmpty(_options.AppName) ? "Feedback" : $"{_options.AppName} feedback")}: {checkedValue.Category}",
            Category = checkedValue.Category,
            Message = checkedValue.Message,
            Page = checkedValue.Page,
            ReplyPossible = checkedValue.ContactEmail is not null,
            ReporterLabel = context.ReporterLabel,
            CreatedAt = _time.GetUtcNow(),
            // Our own names (1.png, 2.webm), never the visitor's. Sent even when storing failed:
            // the bytes are in hand, and the notification is then their only copy.
            // Our own names (1.png, 2.webm), never the visitor's. Sent even when storing failed:
            // the bytes are in hand, and the notification is then their only copy.
            Files = [.. kept.Select((f, i) => new NotificationFile($"{i + 1}.{f.Extension}", f.ContentType, f.Bytes, f.IsImage))],
            FilesNote = Join(
                filesLost ? $"{kept.Count} could not be stored; shown here only" : kept.Count > 0 ? Describe(kept) : null,
                withheld.Note()),
        };
        try
        {
            // A queue delivers later, on its own: each notifier's span keeps this report's span as its parent.
            var parent = Activity.Current?.Context ?? default;
            await _dispatcher.DispatchAsync(notification, (n, ct) => DeliverAsync(n, parent, ct), cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            _logger.LogWarning(ex, "Feedback notification could not be dispatched ({ReportId})", id);
        }
    }

    /// <summary>
    /// Deletes whatever a report's files may have left in the store. The keys are fixed by the contract
    /// (<c>{reportId}/{n}.{extension}</c>), so they are known even when saving failed partway. It runs on
    /// its own token with a time limit, not the request's: when the client disconnects, the request's
    /// token is already cancelled and a store would refuse to delete anything. Best effort: a failure
    /// here is logged and never replaces the error that caused it.
    /// </summary>
    /// <remarks>
    /// If a report store throws after it actually committed the report, the files are deleted while the
    /// saved report still lists them (docs/privacy.md). The service cannot tell the two cases apart.
    /// </remarks>
    private async Task RemoveFilesAsync(Guid reportId, IReadOnlyList<AcceptedFile> files)
    {
        if (_files is null || files.Count == 0)
            return;
        using var timeout = new CancellationTokenSource(CleanupTimeout);
        try
        {
            await _files.DeleteAsync([.. files.Select((f, i) => $"{reportId:D}/{i + 1}.{f.Extension}")], timeout.Token).ConfigureAwait(false);
        }
        catch (NotSupportedException)
        {
            // This store cannot delete (IFileStore's default): nothing to clean up with.
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Feedback files could not be cleaned up ({ReportId})", reportId);
        }
    }

    /// <summary>How long cleanup may take after a failed or abandoned submit.</summary>
    private static readonly TimeSpan CleanupTimeout = TimeSpan.FromSeconds(10);

    private async Task DeliverAsync(FeedbackNotification notification, ActivityContext parent, CancellationToken cancellationToken)
    {
        foreach (var notifier in _notifiers)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(_options.NotifyTimeout);
            using var step = EarfulTelemetry.Source.StartActivity("earful.notify", ActivityKind.Internal, parent);
            step?.SetTag("earful.notifier", notifier.Name);
            try
            {
                await notifier.NotifyAsync(notification, timeout.Token).ConfigureAwait(false);
                EarfulTelemetry.Notifications.Add(1, new("earful.notifier", notifier.Name), new("earful.notification.outcome", "sent"));
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
            {
                step?.SetStatus(ActivityStatusCode.Error, ex.Message);
                EarfulTelemetry.Notifications.Add(1, new("earful.notifier", notifier.Name), new("earful.notification.outcome", "failed"));
                _logger.LogWarning(ex, "Feedback notifier {Notifier} failed ({ReportId})", notifier.Name, notification.ReportId);
            }
        }
    }

    private static string? Join(params string?[] parts)
    {
        var present = parts.Where(p => !string.IsNullOrEmpty(p)).ToArray();
        return present.Length > 0 ? string.Join("; ", present) : null;
    }

    /// <summary>"2 pictures", "1 picture, 1 video".</summary>
    private static string Describe(IReadOnlyList<AcceptedFile> files)
    {
        var videos = files.Count(f => !f.IsImage);
        var pictures = files.Count - videos;
        var parts = new List<string>(2);
        if (pictures > 0)
            parts.Add(pictures == 1 ? "1 picture" : $"{pictures} pictures");
        if (videos > 0)
            parts.Add(videos == 1 ? "1 video" : $"{videos} videos");
        return string.Join(", ", parts);
    }
}
