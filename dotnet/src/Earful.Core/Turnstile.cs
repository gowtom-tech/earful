using System.Text.Json;

namespace Earful;

/// <summary>
/// Options for Cloudflare Turnstile verification.
/// </summary>
public sealed class TurnstileOptions
{
    /// <summary>The site secret key.</summary>
    public string Secret { get; set; } = "";

    /// <summary>Allowed hostnames (empty means no hostname check).</summary>
    public IList<string> Hostnames { get; set; } = [];

    /// <summary>HTTP request timeout. Default 5 seconds.</summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(5);
}

/// <summary>
/// Cloudflare Turnstile challenge verifier. Sends <c>siteverify</c> and checks <c>success</c>
/// (and optionally <c>hostname</c>). An empty or whitespace token returns <c>false</c> without
/// sending a request. The secret is never logged.
/// </summary>
public sealed class TurnstileChallengeVerifier : IFeedbackChallengeVerifier
{
    private static readonly Uri _siteVerifyUrl = new("https://challenges.cloudflare.com/turnstile/v0/siteverify", UriKind.Absolute);
    private readonly HttpClient _httpClient;
    private readonly TurnstileOptions _options;

    /// <summary>
    /// Creates a <see cref="TurnstileChallengeVerifier"/>. Throws <see cref="ArgumentException"/>
    /// when <paramref name="options"/> has an empty or whitespace <see cref="TurnstileOptions.Secret"/>.
    /// </summary>
    /// <param name="httpClient">The HTTP client used to reach <c>challenges.cloudflare.com</c>.</param>
    /// <param name="options">Turnstile configuration.</param>
    public TurnstileChallengeVerifier(HttpClient httpClient, TurnstileOptions options)
    {
        _httpClient = httpClient ?? throw new ArgumentNullException(nameof(httpClient));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        if (string.IsNullOrWhiteSpace(_options.Secret))
            throw new ArgumentException("Turnstile secret must not be empty.", nameof(options));
    }

    /// <inheritdoc />
    public async Task<bool> VerifyAsync(string token, string? remoteIp, CancellationToken cancellationToken = default)
    {
        // Empty / whitespace → false, no network.
        if (string.IsNullOrWhiteSpace(token))
            return false;

        List<KeyValuePair<string, string>> fields = [new("secret", _options.Secret), new("response", token)];
        if (!string.IsNullOrWhiteSpace(remoteIp))
            fields.Add(new("remoteip", remoteIp));
        using var content = new FormUrlEncodedContent(fields);

        using var timeout = new CancellationTokenSource(_options.Timeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeout.Token);

        try
        {
            using var response = await _httpClient.PostAsync(_siteVerifyUrl, content, linked.Token).ConfigureAwait(false);
            using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(linked.Token).ConfigureAwait(false));
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("success", out var success) || success.ValueKind != JsonValueKind.True)
                return false;
            // A token solved on another site (someone embedding your public site key) is refused.
            return _options.Hostnames.Count == 0
                || (root.TryGetProperty("hostname", out var hostname) && hostname.ValueKind == JsonValueKind.String
                    && _options.Hostnames.Contains(hostname.GetString()!, StringComparer.OrdinalIgnoreCase));
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            return false; // unreachable, timed out, or an answer that is not Turnstile's: not a person, as far as we know
        }
    }
}
