using System.Net;
using System.Net.Http.Headers;
using System.Text;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Earful.Discord;

/// <summary>Settings of <see cref="DiscordNotifier"/>.</summary>
public sealed class DiscordNotifierOptions
{
    /// <summary>The channel's webhook URL. A secret: keep it in configuration, never in code. Unset: notifications are skipped.</summary>
    public string? WebhookUrl { get; set; }

    /// <summary>
    /// Ping @everyone with each report. The ping is always this fixed text, never anything the visitor
    /// wrote. Default false.
    /// </summary>
    public bool MentionEveryone { get; set; }

    /// <summary>Overrides the webhook's display name.</summary>
    public string? Username { get; set; }

    /// <summary>Embed colour per category (0xRRGGBB); others use <see cref="DefaultColor"/>.</summary>
    public IDictionary<string, int> Colors { get; } = new Dictionary<string, int>(StringComparer.Ordinal)
    {
        ["bug"] = 0xEF4444,
        ["idea"] = 0xF59E0B,
        ["other"] = 0x71717A,
    };

    /// <summary>Embed colour for categories not in <see cref="Colors"/>.</summary>
    public int DefaultColor { get; set; } = 0x71717A;

    /// <summary>Title prefix per category.</summary>
    public IDictionary<string, string> Emoji { get; } = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        ["bug"] = "🐛",
        ["idea"] = "💡",
        ["other"] = "💬",
    };

    /// <summary>
    /// How long one post may take, files included. Default 30 s; a phone-sized recording to a slow
    /// Discord can need longer.
    /// </summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// The text-only post that follows a failed upload has this long, on its own clock: an upload that
    /// hung until the caller's budget ran out must not take the ping with it. Default 10 s.
    /// </summary>
    public TimeSpan FallbackTimeout { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>Longest wait honoured when Discord answers 429 before the text-only retry. Default 5 s.</summary>
    public TimeSpan MaxRetryWait { get; set; } = TimeSpan.FromSeconds(5);
}

/// <summary>
/// Posts each report to a Discord channel through a webhook: one embed with the visitor's text,
/// the files attached (the first picture shown inside the embed). Never throws: an unset URL,
/// Discord being down or a refused upload all log a warning, because the report is already stored.
/// If the upload with files fails for any reason, the text is posted alone.
/// </summary>
public sealed class DiscordNotifier : INotifier
{
    private readonly HttpClient _http;
    private readonly DiscordNotifierOptions _options;
    private readonly ILogger _logger;

    /// <summary>Creates the notifier.</summary>
    public DiscordNotifier(HttpClient http, DiscordNotifierOptions options, ILogger<DiscordNotifier>? logger = null)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _logger = (ILogger?)logger ?? NullLogger.Instance;
    }

    /// <inheritdoc />
    public string Name => "discord";

    /// <inheritdoc />
    public async Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(notification);
        if (string.IsNullOrWhiteSpace(_options.WebhookUrl))
        {
            _logger.LogInformation("Discord notification skipped (no webhook URL) for {ReportId}", notification.ReportId);
            return;
        }

        // ?wait=true: Discord answers with the created message, so the log can say whether files and ping landed.
        var url = _options.WebhookUrl + (_options.WebhookUrl.Contains('?', StringComparison.Ordinal) ? "&" : "?") + "wait=true";
        if (cancellationToken.IsCancellationRequested)
            return;

        if (notification.Files.Count == 0)
        {
            await TryPostJsonAsync(url, notification, cancellationToken).ConfigureAwait(false);
            return;
        }

        // Whatever stops the upload (refused, a 5xx, a 429, the client's timeout, a resilience
        // pipeline's own exception, a dropped connection, even the caller's budget running out), the
        // team still gets the text, exactly once: the report and its files are stored.
        // Without an HTTP answer the upload may have landed: the fallback must not ping a second time.
        TimeSpan? retryAfter = null;
        var pingAgain = true;
        try
        {
            using var response = await PostWithFilesAsync(url, notification, cancellationToken).ConfigureAwait(false);
            if (response.IsSuccessStatusCode)
            {
                await LogDeliveryAsync(response, notification, cancellationToken).ConfigureAwait(false);
                return;
            }

            _logger.LogWarning("Discord refused the upload ({Status}); posting the text alone for {ReportId}", (int)response.StatusCode, notification.ReportId);
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
                retryAfter = response.Headers.RetryAfter?.Delta ?? TimeSpan.FromSeconds(1);
        }
        catch (Exception ex)
        {
            pingAgain = false;
            _logger.LogWarning(ex, "Discord upload failed; posting the text alone for {ReportId}", notification.ReportId);
        }

        // The text post's own clock, not the caller's (see FallbackTimeout).
        using var fallback = new CancellationTokenSource(_options.FallbackTimeout);
        try
        {
            if (retryAfter is { } wait)
                await Task.Delay(wait < _options.MaxRetryWait ? wait : _options.MaxRetryWait, fallback.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Out of time to wait; try anyway.
        }

        var textOnly = notification with
        {
            Files = [],
            FilesNote = (notification.FilesNote is { } prior ? prior + "; " : "") + "not shown here (the upload to Discord failed)",
        };
        await TryPostJsonAsync(url, textOnly, fallback.Token, pingAgain).ConfigureAwait(false);
    }

    /// <summary>Posts JSON; logs and returns on any failure (a notifier never throws).</summary>
    private async Task TryPostJsonAsync(string url, FeedbackNotification notification, CancellationToken cancellationToken, bool ping = true)
    {
        try
        {
            await PostJsonAsync(url, notification, cancellationToken, ping).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Discord notification could not be sent for {ReportId}", notification.ReportId);
        }
    }

    private async Task PostJsonAsync(string url, FeedbackNotification notification, CancellationToken cancellationToken, bool ping = true)
    {
        using var content = new StringContent(DiscordPayload.Build(notification, _options, ping && _options.MentionEveryone), Encoding.UTF8, "application/json");
        using var response = await _http.PostAsync(new Uri(url), content, cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
        {
            _logger.LogWarning("Discord refused the notification ({Status}) for {ReportId}", (int)response.StatusCode, notification.ReportId);
            return;
        }

        await LogDeliveryAsync(response, notification, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Discord's webhook upload: a <c>payload_json</c> part, then each file as <c>files[i]</c>.</summary>
    private async Task<HttpResponseMessage> PostWithFilesAsync(string url, FeedbackNotification notification, CancellationToken cancellationToken)
    {
        using var content = new MultipartFormDataContent();
        content.Add(new StringContent(DiscordPayload.Build(notification, _options), Encoding.UTF8, "application/json"), "payload_json");
        for (var i = 0; i < notification.Files.Count; i++)
        {
            var file = notification.Files[i];
            var part = new ByteArrayContent(file.Bytes);
            part.Headers.ContentType = new MediaTypeHeaderValue(file.ContentType);
            content.Add(part, $"files[{i}]", file.Name);
        }

        return await _http.PostAsync(new Uri(url), content, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Checks Discord's echo of the message: files attached and the ping parsed, when expected.</summary>
    private async Task LogDeliveryAsync(HttpResponseMessage response, FeedbackNotification notification, CancellationToken cancellationToken)
    {
        var echoed = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        // A file the embed shows (attachment://…) leaves the attachment list for the embed's image, on
        // Discord's CDN, so either place counts.
        var attached = notification.Files.Count == 0
            || echoed.Contains("\"attachments\":[{", StringComparison.Ordinal)
            || echoed.Contains("\"image\":{\"url\":\"https://cdn.discordapp.com/attachments/", StringComparison.Ordinal);
        var pinged = !_options.MentionEveryone || echoed.Contains("\"mention_everyone\":true", StringComparison.Ordinal);
        if (attached && pinged)
            _logger.LogInformation("Discord notification delivered for {ReportId}", notification.ReportId);
        else
            _logger.LogWarning("Discord notification incomplete for {ReportId} (files attached: {Attached}, pinged: {Pinged})", notification.ReportId, attached, pinged);
    }
}
