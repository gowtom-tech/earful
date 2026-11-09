using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Net.Http.Headers;
using System.Text;
using Earful;


namespace Earful.Webhook;

/// <summary>Options for <see cref="WebhookPublisher"/>.</summary>
[Experimental(ExperimentalInfo.Id, UrlFormat = ExperimentalInfo.Url)]
public sealed class WebhookPublisherOptions
{
    /// <summary>The webhook URL to post to. Must be an absolute http/https URI.</summary>
    public Uri? Url { get; set; }

    /// <summary>The signing secret, base64-encoded, optionally prefixed with <c>whsec_</c>.</summary>
    public string? Secret { get; set; }

    /// <summary>
    /// The publisher name used in the outbox. Default <c>"webhook"</c>.
    /// </summary>
    public string Name { get; set; } = "webhook";

    /// <summary>
    /// Whether to include the contact email in events sent through this publisher.
    /// Default false.
    /// </summary>
    public bool IncludeContactEmail { get; set; }

    /// <summary>
    /// How long one publish may take before timing out. Default 10 seconds.
    /// </summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(10);
}

/// <summary>
/// Publishes Earful events as signed Standard Webhooks via HTTP POST.
/// </summary>
[Experimental(ExperimentalInfo.Id, UrlFormat = ExperimentalInfo.Url)]
public sealed class WebhookPublisher : IEventPublisher
{
    private readonly HttpClient _http;
    private readonly WebhookPublisherOptions _options;
    private readonly TimeProvider _timeProvider;

    /// <summary>
    /// Creates a publisher that sends events to <paramref name="options"/>.
    /// </summary>
    /// <param name="http">The HTTP client to use for posting.</param>
    /// <param name="options">Publisher options, including the URL and secret.</param>
    /// <param name="timeProvider">
    /// Provides the current time for webhook timestamps. Defaults to <see cref="TimeProvider.System"/>.
    /// </param>
    /// <exception cref="ArgumentException">
    /// <paramref name="options"/> has an invalid URL, no secret, or a bad secret.
    /// </exception>
    public WebhookPublisher(
        HttpClient http,
        WebhookPublisherOptions options,
        TimeProvider? timeProvider = null)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
        _options = options ?? throw new ArgumentNullException(nameof(options));

        if (options.Url is null)
            throw new ArgumentException("URL is required.", nameof(options));
        if (!options.Url.IsAbsoluteUri)
            throw new ArgumentException("URL must be absolute.", nameof(options));
        if (options.Url.Scheme != Uri.UriSchemeHttp && options.Url.Scheme != Uri.UriSchemeHttps)
            throw new ArgumentException("URL must use http or https.", nameof(options));

        // HttpClient would drop them silently. The message does not repeat them.
        if (!string.IsNullOrEmpty(options.Url.UserInfo))
            throw new ArgumentException("URL must not contain credentials; the receiver checks the signature instead.", nameof(options));
        if (options.Secret is null)
            throw new ArgumentException("Secret is required.", nameof(options));

        // Validate the secret by signing a dummy message.
        StandardWebhooks.Sign(options.Secret, "validate", 0, "validate");

        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <inheritdoc />
    public string Name => _options.Name;

    /// <inheritdoc />
    public bool IncludeContactEmail => _options.IncludeContactEmail;

    /// <summary>
    /// Posts a CloudEvents JSON event as a signed Standard Webhook.
    /// </summary>
    /// <param name="outboxEvent">The event to publish.</param>
    /// <param name="cancellationToken">Token to cancel the operation.</param>
    /// <exception cref="HttpRequestException">
    /// The server returned a non-2xx status code.
    /// </exception>
    public async Task PublishAsync(
        OutboxEvent outboxEvent,
        CancellationToken cancellationToken = default)
    {
        var timestamp = _timeProvider.GetUtcNow().ToUnixTimeSeconds();
        var signature = StandardWebhooks.Sign(
            _options.Secret!, outboxEvent.Id, timestamp, outboxEvent.Json);

        using var content = new StringContent(
            outboxEvent.Json, Encoding.UTF8, "application/cloudevents+json");

        using var request = new HttpRequestMessage(HttpMethod.Post, _options.Url);
        request.Headers.Add("webhook-id", outboxEvent.Id);
        request.Headers.Add("webhook-timestamp", timestamp.ToString(CultureInfo.InvariantCulture));
        request.Headers.Add("webhook-signature", signature);
        request.Content = content;

        using var timeout = new CancellationTokenSource(_options.Timeout, _timeProvider);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(
            timeout.Token, cancellationToken);

        // The body is not needed: only the status decides.
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linked.Token)
            .ConfigureAwait(false);

        // 2xx only: a redirect is not a delivery (the DI client does not follow redirects).
        if (!response.IsSuccessStatusCode)
        {
            throw new HttpRequestException(
                $"Request failed with status code {(int)response.StatusCode}.",
                null,
                response.StatusCode);
        }
    }
}
