using Microsoft.Extensions.Logging;

namespace Earful.Email;

/// <summary>One email attachment, as the transport expects it.</summary>
/// <param name="FileName">The name shown on the attachment.</param>
/// <param name="ContentType">The MIME type, e.g. <c>image/png</c>.</param>
/// <param name="Content">The raw bytes.</param>
public sealed record EmailAttachment(string FileName, string ContentType, byte[] Content);

/// <summary>An email ready to hand to a transport (Nodemailer, Amazon SES, Resend...).</summary>
/// <param name="To">Recipient addresses.</param>
/// <param name="From">Optional sender address.</param>
/// <param name="Subject">The subject line.</param>
/// <param name="Text">Plain-text body.</param>
/// <param name="Attachments">Zero or more attachments.</param>
public sealed record FeedbackEmail(IReadOnlyList<string> To, string? From, string Subject, string Text, IReadOnlyList<EmailAttachment> Attachments);

/// <summary>Configuration for <see cref="EmailNotifier"/>.</summary>
public sealed class EmailNotifierOptions
{
    /// <summary>The team's inbox. Must not be empty when <see cref="EmailNotifier"/> is created.</summary>
    public IList<string> To { get; } = new List<string>();

    /// <summary>Optional sender address included as <c>from</c> when present.</summary>
    public string? From { get; set; }

    /// <summary>Attach file screenshots and recordings. Default true; mind your provider's size limit.</summary>
    public bool AttachFiles { get; set; } = true;

    /// <summary>Sends the email. Bring your own transport: this package has no external dependencies.</summary>
    public Func<FeedbackEmail, CancellationToken, Task>? Send { get; set; }
}

/// <summary>
/// Emails each report to the team. Like every notifier it never receives the visitor's reply
/// address, so it cannot set <c>Reply-To</c>: replying happens from the stored report, on purpose.
/// </summary>
public sealed class EmailNotifier : INotifier
{
    private readonly EmailNotifierOptions _options;
    private readonly ILogger<EmailNotifier>? _logger;

    /// <summary>Creates the notifier.</summary>
    /// <param name="options">Configuration. <see cref="EmailNotifierOptions.To"/> must have at least one
    /// address, and <see cref="EmailNotifierOptions.Send"/> must be set.</param>
    /// <param name="logger">Optional logger.</param>
    /// <exception cref="ArgumentException">When <paramref name="options"/>.To is empty or Send is null.</exception>
    public EmailNotifier(EmailNotifierOptions options, ILogger<EmailNotifier>? logger = null)
    {
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _logger = logger;
        if (_options.To.Count == 0)
            throw new ArgumentException("At least one recipient address is required.", nameof(options));
        if (_options.Send is null)
            throw new ArgumentException("A Send function is required.", nameof(options));
    }

    /// <inheritdoc />
    public string Name => "email";

    /// <inheritdoc />
    public async Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(notification);

        var attach = _options.AttachFiles;
        var email = new FeedbackEmail(
            To: _options.To.ToList(),
            From: _options.From,
            Subject: $"{notification.Title} (#{notification.ShortRef})",
            Text: NotificationText.Render(attach || notification.Files.Count == 0
                ? notification
                : notification with { FilesNote = $"{notification.Files.Count} stored, not attached" }),
            Attachments: attach
                ? notification.Files.Select(f => new EmailAttachment(f.Name, f.ContentType, f.Bytes)).ToList()
                : Array.Empty<EmailAttachment>());

        var send = _options.Send!;
        try
        {
            await send(email, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // The caller gave up (shutdown): nothing to report.
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "Email notification could not be sent for {ReportId}", notification.ReportId);
        }
    }
}
