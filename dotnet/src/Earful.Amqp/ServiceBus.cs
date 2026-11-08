using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

namespace Earful.Amqp;

/// <summary>The parts of an Azure Service Bus connection string Earful uses.</summary>
/// <param name="Host">The namespace host, e.g. acme.servicebus.windows.net.</param>
/// <param name="Port">Only when the endpoint names one (the emulator on another port).</param>
/// <param name="KeyName">SharedAccessKeyName.</param>
/// <param name="Key">SharedAccessKey.</param>
/// <param name="Emulator">UseDevelopmentEmulator=true: plain AMQP, no TLS.</param>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public sealed record ServiceBusSettings(string Host, int? Port, string KeyName, string Key, bool Emulator)
{
    /// <summary>Parses <c>Endpoint=sb://...;SharedAccessKeyName=...;SharedAccessKey=...[;UseDevelopmentEmulator=true]</c>.</summary>
    public static ServiceBusSettings Parse(string connectionString)
    {
        ArgumentNullException.ThrowIfNull(connectionString);
        var parts = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var part in connectionString.Split(';'))
        {
            var i = part.IndexOf('=', StringComparison.Ordinal);
            if (i > 0)
                parts[part[..i].Trim()] = part[(i + 1)..].Trim();
        }

        if (!parts.TryGetValue("Endpoint", out var endpoint) || !parts.TryGetValue("SharedAccessKeyName", out var keyName) || !parts.TryGetValue("SharedAccessKey", out var key))
            throw new ArgumentException("The Service Bus connection string needs Endpoint, SharedAccessKeyName and SharedAccessKey.", nameof(connectionString));
        var uri = new Uri(endpoint);
        return new ServiceBusSettings(
            uri.Host,
            uri.IsDefaultPort || uri.Port <= 0 ? null : uri.Port,
            keyName,
            key,
            parts.TryGetValue("UseDevelopmentEmulator", out var emulator) && string.Equals(emulator, "true", StringComparison.OrdinalIgnoreCase));
    }
}

/// <summary>Service Bus shared access signatures, byte for byte as the TypeScript publisher writes them.</summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public static class ServiceBusSas
{
    /// <summary>
    /// <c>SharedAccessSignature sr=&lt;audience&gt;&amp;sig=&lt;HMAC-SHA256 of "&lt;audience&gt;\n&lt;expiry&gt;"&gt;&amp;se=&lt;expiry&gt;&amp;skn=&lt;key name&gt;</c>,
    /// with the audience URL-encoded and the key used as UTF-8 text, as Service Bus checks it.
    /// </summary>
    public static string Token(string audience, string keyName, string key, long expiresAt)
    {
        ArgumentNullException.ThrowIfNull(audience);
        ArgumentNullException.ThrowIfNull(keyName);
        ArgumentNullException.ThrowIfNull(key);
        var resource = Uri.EscapeDataString(audience);
        var expiry = expiresAt.ToString(CultureInfo.InvariantCulture);
        var signature = Convert.ToBase64String(HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), Encoding.UTF8.GetBytes($"{resource}\n{expiry}")));
        return $"SharedAccessSignature sr={resource}&sig={Uri.EscapeDataString(signature)}&se={expiry}&skn={Uri.EscapeDataString(keyName)}";
    }
}
