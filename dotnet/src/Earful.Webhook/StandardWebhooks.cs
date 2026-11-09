using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Earful.Webhook;

/// <summary>Shared constants for experimental warnings.</summary>
internal static class ExperimentalInfo
{
    /// <summary>The diagnostic raised on every experimental Earful API until the caller opts in.</summary>
    public const string Id = "EARFUL001";

    /// <summary>The URL explaining stability levels.</summary>
    public const string Url =
        "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10";
}

/// <summary>
/// Signs webhook payloads and verifies incoming webhook requests using the Standard Webhooks
/// specification.
/// </summary>
[Experimental(ExperimentalInfo.Id, UrlFormat = ExperimentalInfo.Url)]
public static class StandardWebhooks
{
    /// <summary>
    /// Signs <paramref name="body"/> with HMAC-SHA256 using <paramref name="secret"/>, returning
    /// a <c>v1,&lt;signature&gt;</c> string compatible with the Standard Webhooks specification.
    /// </summary>
    /// <param name="secret">Base64-encoded secret, optionally prefixed with <c>whsec_</c>.</param>
    /// <param name="messageId">The webhook ID.</param>
    /// <param name="timestamp">Unix timestamp in seconds.</param>
    /// <param name="body">The unsigned request body.</param>
    /// <returns>A signature string in the form <c>v1,&lt;base64(hmac)&gt;</c>.</returns>
    /// <exception cref="ArgumentException">
    /// <paramref name="secret"/> is not a valid base64 string or the decoded key is not 24-64 bytes.
    /// </exception>
    public static string Sign(string secret, string messageId, long timestamp, string body)
    {
        var key = DecodeKey(secret);
        var payload = $"{messageId}.{timestamp}.{body}";
        var hmac = HMACSHA256.HashData(key, Encoding.UTF8.GetBytes(payload));
        return "v1," + Convert.ToBase64String(hmac);
    }

    /// <summary>
    /// Verifies a webhook request by checking the signature in the provided headers.
    /// </summary>
    /// <param name="secret">The expected secret.</param>
    /// <param name="header">
    /// A function that returns the value for a given header name, or null if missing.
    /// </param>
    /// <param name="body">The request body that was signed.</param>
    /// <param name="now">The current time, used for timestamp tolerance.</param>
    /// <param name="tolerance">
    /// Maximum allowed skew between the request timestamp and <paramref name="now"/>.
    /// Defaults to five minutes.
    /// </param>
    /// <exception cref="WebhookVerificationException">
    /// Any header is missing, the timestamp is invalid, the request is too old/new, or
    /// no signature matches.
    /// </exception>
    public static void Verify(
        string secret,
        Func<string, string?> header,
        string body,
        DateTimeOffset now,
        TimeSpan? tolerance = null)
    {
        var id = header("webhook-id");
        var timestampStr = header("webhook-timestamp");
        var signatureHeader = header("webhook-signature");

        if (id is null)
            throw new WebhookVerificationException("Missing required header: webhook-id");
        if (timestampStr is null)
            throw new WebhookVerificationException("Missing required header: webhook-timestamp");
        if (signatureHeader is null)
            throw new WebhookVerificationException("Missing required header: webhook-signature");

        if (!long.TryParse(timestampStr, NumberStyles.None, CultureInfo.InvariantCulture, out var timestamp))
            throw new WebhookVerificationException("webhook-timestamp is not a valid integer");

        // Past the year 9999 DateTimeOffset cannot hold it; it is outside any tolerance anyway.
        if (timestamp > DateTimeOffset.MaxValue.ToUnixTimeSeconds())
            throw new WebhookVerificationException("Webhook timestamp is outside the tolerance window");

        var allowed = tolerance ?? TimeSpan.FromMinutes(5);
        var diff = now - DateTimeOffset.FromUnixTimeSeconds(timestamp);
        if (diff > allowed || diff < -allowed)
            throw new WebhookVerificationException("Webhook timestamp is outside the tolerance window");

        var expected = HMACSHA256.HashData(DecodeKey(secret), Encoding.UTF8.GetBytes($"{id}.{timestamp}.{body}"));
        Span<byte> candidate = stackalloc byte[64];
        foreach (var entry in signatureHeader.Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            var parts = entry.Split(',', 2);
            if (parts.Length != 2 || parts[0] != "v1")
                continue;
            // A malformed signature is a mismatch, not a crash.
            if (Convert.TryFromBase64String(parts[1], candidate, out var written)
                && CryptographicOperations.FixedTimeEquals(candidate[..written], expected))
                return;
        }

        throw new WebhookVerificationException("No matching signature found");
    }

    private static byte[] DecodeKey(string secret)
    {
        ArgumentNullException.ThrowIfNull(secret);
        var raw = secret.StartsWith("whsec_", StringComparison.Ordinal)
            ? secret.Substring("whsec_".Length)
            : secret;

        byte[] key;
        try
        {
            key = Convert.FromBase64String(raw);
        }
        catch (FormatException ex)
        {
            throw new ArgumentException("Secret is not a valid base64 string.", nameof(secret), ex);
        }

        if (key.Length < 24 || key.Length > 64)
            throw new ArgumentException(
                "Decoded secret must be between 24 and 64 bytes.", nameof(secret));

        return key;
    }
}

/// <summary>Thrown when a webhook signature or timestamp verification fails.</summary>
[Experimental(ExperimentalInfo.Id, UrlFormat = ExperimentalInfo.Url)]
public sealed class WebhookVerificationException : Exception
{
    /// <summary>Creates a <see cref="WebhookVerificationException"/> with a default message.</summary>
    public WebhookVerificationException() : base("Webhook verification failed.")
    {
    }

    /// <summary>Creates a <see cref="WebhookVerificationException"/> with an error message.</summary>
    /// <param name="message">The error message.</param>
    public WebhookVerificationException(string message) : base(message)
    {
    }

    /// <summary>
    /// Creates a <see cref="WebhookVerificationException"/> with an error message and inner exception.
    /// </summary>
    /// <param name="message">The error message.</param>
    /// <param name="inner">The inner exception.</param>
    public WebhookVerificationException(string message, Exception inner) : base(message, inner)
    {
    }
}
