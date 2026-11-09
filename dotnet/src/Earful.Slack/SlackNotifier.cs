using System.Text;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Earful.Slack;

/// <summary>Settings of <see cref="SlackNotifier"/>.</summary>
public sealed class SlackNotifierOptions
{
    /// <summary>The incoming webhook URL. A secret: keep it in configuration, never in code. Unset: notifications are skipped.</summary>
    public string? WebhookUrl { get; set; }

    /// <summary>How long one post may take. Default 10 s.</summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(10);
}

/// <summary>
/// Posts each report to a Slack channel through an incoming webhook. Files cannot be attached to a
/// webhook post; the message says how many were not shown. Never throws: an unset URL, Slack being
/// down or a refused post all log a warning, because the report is already stored.
/// </summary>
public sealed class SlackNotifier : INotifier
{
    private readonly HttpClient _http;
    private readonly SlackNotifierOptions _options;
    private readonly ILogger _logger;

    /// <summary>Creates the notifier.</summary>
    public SlackNotifier(HttpClient http, SlackNotifierOptions options, ILogger<SlackNotifier>? logger = null)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _logger = (ILogger?)logger ?? NullLogger.Instance;
    }

    /// <inheritdoc />
    public string Name => "slack";

    /// <inheritdoc />
    public async Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(notification);
        var url = _options.WebhookUrl?.Trim();
        if (string.IsNullOrEmpty(url))
        {
            _logger.LogInformation("Slack notification skipped (no webhook URL) for {ReportId}", notification.ReportId);
            return;
        }

        try
        {
            using var content = new StringContent(SlackPayload.Build(notification), Encoding.UTF8, "application/json");
            using var response = await _http.PostAsync(new Uri(url), content, cancellationToken).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
                _logger.LogWarning("Slack refused the notification ({Status}) for {ReportId}", (int)response.StatusCode, notification.ReportId);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // The caller gave up (shutdown): nothing to report.
        }
        catch (Exception ex)
        {
            // The exception's type only: an HttpRequestException's message can carry the URL, which is the credential.
            _logger.LogWarning("Slack notification could not be sent ({Error}) for {ReportId}", ex.GetType().Name, notification.ReportId);
        }
    }
}
