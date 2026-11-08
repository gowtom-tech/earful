using System.Diagnostics.CodeAnalysis;
using System.Text;
using System.Text.Json;
using Amqp;
using Amqp.Framing;

namespace Earful.Amqp;

/// <summary>Builds the AMQP message and address for an event, as the TypeScript publisher does.</summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public static class AmqpMessages
{
    private const string ContentType = "application/cloudevents+json; charset=utf-8";

    /// <summary>
    /// Fills <c>{category}</c> (the report's category, or <c>none</c> for events without one, such
    /// as status changes) and <c>{type}</c> (the event type) in an address.
    /// </summary>
    public static string ResolveAddress(string template, OutboxEvent e)
    {
        ArgumentNullException.ThrowIfNull(template);
        ArgumentNullException.ThrowIfNull(e);
        return template
            .Replace("{category}", CategoryOf(e.Json) ?? "none", StringComparison.Ordinal)
            .Replace("{type}", e.Type, StringComparison.Ordinal);
    }

    /// <summary>
    /// The message for an event: durable, <c>message-id</c> = the event id (the idempotency key),
    /// <c>subject</c> = the event type, the CloudEvent in one data section, and <c>type</c>,
    /// <c>reportId</c> and <c>category</c> (when there is one) as application properties.
    /// </summary>
    public static Message ToMessage(OutboxEvent e)
    {
        ArgumentNullException.ThrowIfNull(e);
        var message = new Message
        {
            Header = new Header { Durable = true },
            Properties = new Properties { MessageId = e.Id, Subject = e.Type, ContentType = ContentType },
            ApplicationProperties = new ApplicationProperties(),
            BodySection = new Data { Binary = Encoding.UTF8.GetBytes(e.Json) },
        };
        message.ApplicationProperties["type"] = e.Type;
        message.ApplicationProperties["reportId"] = e.ReportId.ToString("D");
        if (CategoryOf(e.Json) is { } category)
            message.ApplicationProperties["category"] = category;
        return message;
    }

    internal static string? CategoryOf(string json)
    {
        try
        {
            using var document = JsonDocument.Parse(json);
            return document.RootElement.ValueKind == JsonValueKind.Object
                && document.RootElement.TryGetProperty("data", out var data)
                && data.ValueKind == JsonValueKind.Object
                && data.TryGetProperty("category", out var category)
                && category.ValueKind == JsonValueKind.String
                ? category.GetString()
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }
}
