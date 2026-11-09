using System.Diagnostics.CodeAnalysis;
using System.Text;
using System.Text.Json;
using Amazon.SimpleNotificationService;
using Amazon.SimpleNotificationService.Model;
using Amazon.SQS;
using Amazon.SQS.Model;

namespace Earful.Aws;

/// <summary>What the SQS and SNS publishers share.</summary>
[Experimental(AwsEvents.Experimental, UrlFormat = AwsEvents.Url)]
internal static class AwsEvents
{
    public const string Experimental = "EARFUL001";

    /// <summary>
    /// SQS refuses a message holding any character outside #x9, #xA, #xD, #x20-#xD7FF, #xE000-#xFFFD
    /// and #x10000-#x10FFFF (U+FFFE and U+FFFF, which visitor text can carry, included), and would
    /// refuse it on every retry. Those become U+FFFD in the body SQS gets; the stored event is unchanged.
    /// </summary>
    public static string SqsSafe(string text)
    {
        var builder = new StringBuilder(text.Length);
        Span<char> chars = stackalloc char[2];

        // EnumerateRunes already turns a lone surrogate into U+FFFD.
        foreach (var rune in text.EnumerateRunes())
        {
            var c = rune.Value;
            var allowed = c is 0x9 or 0xA or 0xD or (>= 0x20 and <= 0xD7FF) or (>= 0xE000 and <= 0xFFFD) or >= 0x10000;
            builder.Append(chars[..(allowed ? rune : Rune.ReplacementChar).EncodeToUtf16(chars)]);
        }

        return builder.ToString();
    }
    public const string Url = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10";

    /// <summary>The report's category, when the event has one (created events do; status changes do not).</summary>
    public static string? Category(string json)
    {
        try
        {
            using var document = JsonDocument.Parse(json);
            return document.RootElement.TryGetProperty("data", out var data)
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

    /// <summary>type, reportId and category (when there is one), as string attributes.</summary>
    public static IEnumerable<(string Name, string Value)> Attributes(OutboxEvent e)
    {
        yield return ("type", e.Type);
        yield return ("reportId", e.ReportId.ToString("D"));
        if (Category(e.Json) is { } category)
            yield return ("category", category);
    }

    /// <summary>FIFO queues and topics end in ".fifo".</summary>
    public static bool IsFifo(string nameOrUrl) => nameOrUrl.EndsWith(".fifo", StringComparison.Ordinal);
}

/// <summary>Settings of <see cref="SqsPublisher"/>.</summary>
[Experimental(AwsEvents.Experimental, UrlFormat = AwsEvents.Url)]
public sealed class SqsPublisherOptions
{
    /// <summary>The queue URL. A FIFO queue (ending in .fifo) gets deduplication and group ids.</summary>
    public string? QueueUrl { get; set; }

    /// <summary>Deliveries are recorded under this name; keep it stable. Default "sqs".</summary>
    public string Name { get; set; } = "sqs";

    /// <summary>Carry the reply email. Default false (docs/events.md#privacy).</summary>
    public bool IncludeContactEmail { get; set; }
}

/// <summary>
/// Sends each event as one SQS message: the CloudEvent as the body, and type, reportId and category
/// (when there is one) as string attributes. On a FIFO queue, MessageDeduplicationId is the event id
/// and MessageGroupId the report id. Throws when SQS does not take the message, so the relay retries.
/// </summary>
[Experimental(AwsEvents.Experimental, UrlFormat = AwsEvents.Url)]
public sealed class SqsPublisher : IEventPublisher
{
    private readonly IAmazonSQS _client;
    private readonly SqsPublisherOptions _options;

    /// <summary>Creates the publisher over <paramref name="client"/> (credentials from the SDK's default chain unless you configured others).</summary>
    public SqsPublisher(IAmazonSQS client, SqsPublisherOptions options)
    {
        _client = client ?? throw new ArgumentNullException(nameof(client));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        if (string.IsNullOrEmpty(options.QueueUrl))
            throw new ArgumentException("An SQS publisher needs a QueueUrl.", nameof(options));
    }

    /// <inheritdoc />
    public string Name => _options.Name;

    /// <inheritdoc />
    public bool IncludeContactEmail => _options.IncludeContactEmail;

    /// <inheritdoc />
    public async Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(outboxEvent);
        var request = new SendMessageRequest
        {
            QueueUrl = _options.QueueUrl,
            MessageBody = AwsEvents.SqsSafe(outboxEvent.Json),
            MessageAttributes = AwsEvents.Attributes(outboxEvent)
                .ToDictionary(a => a.Name, a => new Amazon.SQS.Model.MessageAttributeValue { DataType = "String", StringValue = a.Value }, StringComparer.Ordinal),
        };
        if (AwsEvents.IsFifo(_options.QueueUrl!))
        {
            request.MessageDeduplicationId = outboxEvent.Id;
            request.MessageGroupId = outboxEvent.ReportId.ToString("D");
        }

        await _client.SendMessageAsync(request, cancellationToken).ConfigureAwait(false);
    }
}

/// <summary>Settings of <see cref="SnsPublisher"/>.</summary>
[Experimental(AwsEvents.Experimental, UrlFormat = AwsEvents.Url)]
public sealed class SnsPublisherOptions
{
    /// <summary>The topic ARN. A FIFO topic (ending in .fifo) gets deduplication and group ids.</summary>
    public string? TopicArn { get; set; }

    /// <summary>Deliveries are recorded under this name; keep it stable. Default "sns".</summary>
    public string Name { get; set; } = "sns";

    /// <summary>Carry the reply email. Default false (docs/events.md#privacy).</summary>
    public bool IncludeContactEmail { get; set; }
}

/// <summary>
/// Publishes each event to an SNS topic: the CloudEvent as the message, and type, reportId and
/// category as attributes that subscription filter policies can match. On a FIFO topic,
/// MessageDeduplicationId is the event id and MessageGroupId the report id.
/// </summary>
[Experimental(AwsEvents.Experimental, UrlFormat = AwsEvents.Url)]
public sealed class SnsPublisher : IEventPublisher
{
    private readonly IAmazonSimpleNotificationService _client;
    private readonly SnsPublisherOptions _options;

    /// <summary>Creates the publisher over <paramref name="client"/>.</summary>
    public SnsPublisher(IAmazonSimpleNotificationService client, SnsPublisherOptions options)
    {
        _client = client ?? throw new ArgumentNullException(nameof(client));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        if (string.IsNullOrEmpty(options.TopicArn))
            throw new ArgumentException("An SNS publisher needs a TopicArn.", nameof(options));
    }

    /// <inheritdoc />
    public string Name => _options.Name;

    /// <inheritdoc />
    public bool IncludeContactEmail => _options.IncludeContactEmail;

    /// <inheritdoc />
    public async Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(outboxEvent);
        var request = new PublishRequest
        {
            TopicArn = _options.TopicArn,
            Message = outboxEvent.Json,
            MessageAttributes = AwsEvents.Attributes(outboxEvent)
                .ToDictionary(a => a.Name, a => new Amazon.SimpleNotificationService.Model.MessageAttributeValue { DataType = "String", StringValue = a.Value }, StringComparer.Ordinal),
        };
        if (AwsEvents.IsFifo(_options.TopicArn!))
        {
            request.MessageDeduplicationId = outboxEvent.Id;
            request.MessageGroupId = outboxEvent.ReportId.ToString("D");
        }

        await _client.PublishAsync(request, cancellationToken).ConfigureAwait(false);
    }
}
