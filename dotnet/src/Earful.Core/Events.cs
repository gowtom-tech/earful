using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Earful;

/// <summary>Where the stability levels are explained (docs/versioning.md).</summary>
internal static class Experimental
{
    /// <summary>The diagnostic every experimental Earful API raises until the caller opts in.</summary>
    public const string Events = "EARFUL001";

    /// <summary>Where to read about it.</summary>
    public const string Url = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10";
}

/// <summary>The report event types (CloudEvents <c>type</c>).</summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public static class ReportEventTypes
{
    /// <summary>A report was stored.</summary>
    public const string Created = "dev.earful.report.created.v1";

    /// <summary>A report's triage status changed.</summary>
    public const string StatusChanged = "dev.earful.report.status_changed.v1";

    private const string SchemaBase = "https://raw.githubusercontent.com/gowtom-tech/earful/main/contract/events/";

    /// <summary>The JSON Schema of an event type (the CloudEvents <c>dataschema</c>).</summary>
    public static string SchemaOf(string type) => type switch
    {
        Created => SchemaBase + "report.created.v1.schema.json",
        StatusChanged => SchemaBase + "report.status_changed.v1.schema.json",
        _ => throw new ArgumentOutOfRangeException(nameof(type), type, "not an Earful event type"),
    };
}

/// <summary>A related resource, e.g. ("pull-request", "https://github.com/acme/shop/pull/42").</summary>
/// <param name="Rel">What the link is.</param>
/// <param name="Href">Where.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record EventLink(string Rel, string Href);

/// <summary>
/// The W3C trace context an event carries (CloudEvents' distributed tracing extension), so a consumer
/// can join the trace of the work that produced it. A malformed traceparent is left off the event
/// together with its tracestate; a malformed tracestate is left off alone. See docs/events.md.
/// </summary>
/// <param name="TraceParent">W3C <c>traceparent</c>: <c>00-{trace id}-{span id}-{flags}</c>, lowercase hex.</param>
/// <param name="TraceState">W3C <c>tracestate</c>, when there is one.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record EventTraceContext(string TraceParent, string? TraceState = null)
{
    /// <summary>
    /// The current activity's W3C trace context, or <c>null</c> when there is no active
    /// <see cref="Activity"/>, or when it is not in W3C format.
    /// </summary>
    public static EventTraceContext? Current
    {
        get
        {
            var activity = Activity.Current;
            if (activity is null || activity.IdFormat != ActivityIdFormat.W3C)
                return null;
            var traceParent = $"00-{activity.TraceId.ToHexString()}-{activity.SpanId.ToHexString()}-{((activity.ActivityTraceFlags & ActivityTraceFlags.Recorded) != 0 ? "01" : "00")}";
            var traceState = activity.TraceStateString;
            if (traceState is not null && traceState.Length == 0)
                traceState = null;
            return new EventTraceContext(traceParent, traceState);
        }
    }

    // \z, not $: in .NET $ also matches before a final newline.
    private static readonly Regex TraceParentPattern = new(@"\A00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}\z", RegexOptions.CultureInvariant);

    /// <summary>
    /// Validates the <see cref="TraceParent"/> format. The tracestate is validated
    /// separately so a bad tracestate never suppresses a valid traceparent.
    /// </summary>
    internal bool IsValidTraceParent() => TraceParentPattern.IsMatch(TraceParent);

    /// <summary>
    /// Validates <see cref="TraceState"/>: non-empty, at most 512 characters,
    /// and every character in the printable ASCII range (0x20–0x7E).
    /// </summary>
    internal bool IsValidTraceState() =>
        TraceState is { Length: > 0, Length: <= 512 } && TraceState.All(c => c >= 0x20 && c <= 0x7E);
}

/// <summary>Who changed a status and why, carried by its event (not stored on the report).</summary>
/// <param name="Actor">As the host names them, e.g. "user:42" or "agent:triage-bot".</param>
/// <param name="Reason">Why, in the actor's words.</param>
/// <param name="Links">Related resources, e.g. the pull request.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record StatusChangeDetails(string? Actor = null, string? Reason = null, IReadOnlyList<EventLink>? Links = null);

/// <summary>
/// A status change, as the store saw it when it made it. Statuses are an open set: today new,
/// addressed or dismissed, with more to come, so consumers must accept values they do not know.
/// </summary>
/// <param name="ReportId">The report.</param>
/// <param name="PreviousStatus">Before the change.</param>
/// <param name="Status">After the change.</param>
/// <param name="Resolution">The triage note after the change.</param>
/// <param name="ChangedAt">When.</param>
/// <param name="Sequence">1 for the report's first status change, 2 for the next, ...</param>
/// <param name="Actor">Who made it, when given.</param>
/// <param name="Reason">Why, when given.</param>
/// <param name="Links">Related resources, when given.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record StatusChange(
    Guid ReportId,
    string PreviousStatus,
    string Status,
    string? Resolution,
    DateTimeOffset ChangedAt,
    int Sequence,
    string? Actor = null,
    string? Reason = null,
    IReadOnlyList<EventLink>? Links = null);

/// <summary>
/// Builds the CloudEvents 1.0 (structured JSON) that Earful sends. The outbox and the relay know
/// nothing of these types (a delivery is an id, a type string and opaque JSON), so a new event type
/// needs a builder here and nothing in the stores or the relay. The JSON is byte for byte the same
/// as the TypeScript implementation's (contract/events/golden).
/// </summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public static class ReportEvents
{
    /// <summary><c>{reportId}:{type}:{sequence}</c>: stable, and the idempotency key everywhere.</summary>
    public static string EventId(Guid reportId, string type, int sequence) =>
        $"{reportId:D}:{type}:{sequence.ToString(CultureInfo.InvariantCulture)}";

    /// <summary>
    /// <c>dev.earful.report.created.v1</c> as JSON. The reply email is carried only when
    /// <paramref name="includeContactEmail"/> is set. Files are the report's stored files, the keys
    /// the file store returned (after any sanitising), never the uploads as received or their bytes.
    /// </summary>
    public static string Created(FeedbackReport report, string source, bool includeContactEmail) =>
        Created(report, source, includeContactEmail, traceContext: null);

    /// <summary>
    /// <c>dev.earful.report.created.v1</c> as JSON, carrying <paramref name="traceContext"/> as the
    /// CloudEvents <c>traceparent</c> and <c>tracestate</c> attributes when they are well formed.
    /// </summary>
    public static string Created(FeedbackReport report, string source, bool includeContactEmail = false, EventTraceContext? traceContext = null)
    {
        ArgumentNullException.ThrowIfNull(report);
        var data = new List<KeyValuePair<string, object?>>
        {
            new("reportId", report.Id.ToString("D")),
            new("shortRef", report.Id.ToString("N")[..8]),
            new("category", report.Category),
            new("message", report.Message),
            new("page", report.Page),
            new("reporterId", report.ReporterId),
            new("replyPossible", report.ContactEmail is not null),
            new("createdAt", Iso(report.CreatedAt)),
            new("files", report.Files.Select(f => (object?)File(f.Key, f.ContentType, f.Size, null, null)).ToList()),
        };
        if (includeContactEmail)
            data.Add(new("contactEmail", report.ContactEmail));
        return Envelope(ReportEventTypes.Created, report.Id, 1, source, report.CreatedAt, data, traceContext);
    }

    /// <summary><c>dev.earful.report.status_changed.v1</c> as JSON.</summary>
    public static string StatusChanged(StatusChange change, string source) => StatusChanged(change, source, traceContext: null);

    /// <summary>
    /// <c>dev.earful.report.status_changed.v1</c> as JSON, carrying <paramref name="traceContext"/> as
    /// the CloudEvents <c>traceparent</c> and <c>tracestate</c> attributes when they are well formed.
    /// </summary>
    public static string StatusChanged(StatusChange change, string source, EventTraceContext? traceContext)
    {
        ArgumentNullException.ThrowIfNull(change);
        var id = change.ReportId;
        var data = new List<KeyValuePair<string, object?>>
        {
            new("reportId", id.ToString("D")),
            new("shortRef", id.ToString("N")[..8]),
            new("previousStatus", change.PreviousStatus),
            new("status", change.Status),
            new("resolution", change.Resolution),
            new("changedAt", Iso(change.ChangedAt)),
        };
        // Optional, and left out (not null) when absent, so adding them changed no existing event.
        if (change.Actor is not null)
            data.Add(new("actor", change.Actor));
        if (change.Reason is not null)
            data.Add(new("reason", change.Reason));
        if (change.Links is not null)
        {
            data.Add(new("links", change.Links
                .Select(l => (object?)new List<KeyValuePair<string, object?>> { new("rel", l.Rel), new("href", l.Href) })
                .ToList()));
        }

        return Envelope(ReportEventTypes.StatusChanged, id, change.Sequence, source, change.ChangedAt, data, traceContext);
    }

    /// <summary>
    /// For account deletion: the same event without the reporter id, reply email and file list, so
    /// an event still waiting in the outbox no longer carries them. Status changes are unchanged.
    /// </summary>
    public static string Anonymize(string json)
    {
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        if (root.GetProperty("type").GetString() != ReportEventTypes.Created)
            return json;
        var d = root.GetProperty("data");
        var data = new List<KeyValuePair<string, object?>>
        {
            new("reportId", d.GetProperty("reportId").GetString()),
            new("shortRef", d.GetProperty("shortRef").GetString()),
            new("category", d.GetProperty("category").GetString()),
            new("message", d.GetProperty("message").GetString()),
            new("page", d.GetProperty("page").GetString()),
            new("reporterId", null),
            new("replyPossible", d.GetProperty("replyPossible").GetBoolean()),
            new("createdAt", d.GetProperty("createdAt").GetString()),
            new("files", new List<object?>()),
        };
        if (d.TryGetProperty("contactEmail", out _))
            data.Add(new("contactEmail", null));
        var envelope = new List<KeyValuePair<string, object?>>
        {
            new("specversion", root.GetProperty("specversion").GetString()),
            new("id", root.GetProperty("id").GetString()),
            new("source", root.GetProperty("source").GetString()),
            new("type", root.GetProperty("type").GetString()),
            new("subject", root.GetProperty("subject").GetString()),
            new("time", root.GetProperty("time").GetString()),
            new("datacontenttype", root.GetProperty("datacontenttype").GetString()),
            new("dataschema", root.GetProperty("dataschema").GetString()),
        };
        // The trace context stays, where Created put it (docs/events.md: only the reporter id, reply
        // email and file keys are stripped), as in TypeScript.
        foreach (var name in new[] { "traceparent", "tracestate" })
        {
            if (root.TryGetProperty(name, out var value))
                envelope.Add(new(name, value.GetString()));
        }

        envelope.Add(new("data", data));
        return Write(envelope);
    }

    private static List<KeyValuePair<string, object?>> File(string key, string contentType, long size, string? url, string? urlExpiresAt)
    {
        var file = new List<KeyValuePair<string, object?>> { new("key", key), new("contentType", contentType), new("size", size) };
        if (url is not null)
            file.Add(new("url", url));
        if (urlExpiresAt is not null)
            file.Add(new("urlExpiresAt", urlExpiresAt));
        return file;
    }

    private static string Envelope(string type, Guid reportId, int sequence, string source, DateTimeOffset time, List<KeyValuePair<string, object?>> data, EventTraceContext? traceContext)
    {
        if (string.IsNullOrEmpty(source))
            throw new ArgumentException("Earful events need a source, e.g. the site's https URL.", nameof(source));

        var props = new List<KeyValuePair<string, object?>>(
        [
            new("specversion", "1.0"),
            new("id", EventId(reportId, type, sequence)),
            new("source", source),
            new("type", type),
            new("subject", reportId.ToString("D")),
            new("time", Iso(time)),
            new("datacontenttype", "application/json"),
            new("dataschema", ReportEventTypes.SchemaOf(type)),
            new("data", data),
        ]);

        // After dataschema, before data, and only when well formed: a consumer must be able to trust it.
        if (traceContext is { } tc && tc.IsValidTraceParent())
        {
            props.Insert(props.Count - 1, new("traceparent", tc.TraceParent));
            if (tc.IsValidTraceState())
                props.Insert(props.Count - 1, new("tracestate", tc.TraceState));
        }

        return Write(props);
    }

    /// <summary>ISO 8601 in UTC with milliseconds, as JavaScript's toISOString writes it.</summary>
    internal static string Iso(DateTimeOffset at) =>
        at.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    private static string Write(List<KeyValuePair<string, object?>> value)
    {
        var sb = new StringBuilder(512);
        WriteValue(sb, value);
        return sb.ToString();
    }

    /// <summary>Writes JSON exactly as JavaScript's JSON.stringify does, so both languages agree byte for byte.</summary>
    private static void WriteValue(StringBuilder sb, object? value)
    {
        switch (value)
        {
            case null:
                sb.Append("null");
                break;
            case string s:
                WriteString(sb, s);
                break;
            case bool b:
                sb.Append(b ? "true" : "false");
                break;
            case long n:
                sb.Append(n.ToString(CultureInfo.InvariantCulture));
                break;
            case List<KeyValuePair<string, object?>> members:
                sb.Append('{');
                for (var i = 0; i < members.Count; i++)
                {
                    if (i > 0)
                        sb.Append(',');
                    WriteString(sb, members[i].Key);
                    sb.Append(':');
                    WriteValue(sb, members[i].Value);
                }

                sb.Append('}');
                break;
            case List<object?> items:
                sb.Append('[');
                for (var i = 0; i < items.Count; i++)
                {
                    if (i > 0)
                        sb.Append(',');
                    WriteValue(sb, items[i]);
                }

                sb.Append(']');
                break;
            default:
                throw new ArgumentException($"Cannot write {value.GetType()} as event JSON.", nameof(value));
        }
    }

    private static void WriteString(StringBuilder sb, string s)
    {
        sb.Append('"');
        for (var i = 0; i < s.Length; i++)
        {
            var c = s[i];
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20)
                    {
                        Unicode(sb, c);
                    }
                    else if (char.IsHighSurrogate(c) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]))
                    {
                        sb.Append(c).Append(s[i + 1]);
                        i++;
                    }
                    else if (char.IsSurrogate(c))
                    {
                        // A lone surrogate: well-formed JSON.stringify escapes it rather than write invalid UTF-8.
                        Unicode(sb, c);
                    }
                    else
                    {
                        sb.Append(c);
                    }

                    break;
            }
        }

        sb.Append('"');
    }

    private static void Unicode(StringBuilder sb, char c) =>
        sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
}
