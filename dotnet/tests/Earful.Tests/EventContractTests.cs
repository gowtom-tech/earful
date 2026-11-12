using System.Text;
using System.Text.Json;

namespace Earful.Tests;

/// <summary>
/// The .NET events must be the golden files byte for byte, the same files the TypeScript tests
/// check (contract/test/events.test.ts), so both languages emit identical JSON.
/// </summary>
public class EventContractTests
{
    internal static string GoldenDir
    {
        get
        {
            for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
            {
                var candidate = Path.Combine(dir.FullName, "contract", "events", "golden");
                if (Directory.Exists(candidate))
                    return candidate;
            }

            throw new DirectoryNotFoundException("contract/events/golden not found above " + AppContext.BaseDirectory);
        }
    }

    private static readonly JsonElement Input = JsonDocument.Parse(File.ReadAllText(Path.Combine(GoldenDir, "input.json"))).RootElement;

    private static string Source => Input.GetProperty("source").GetString()!;

    internal static FeedbackReport Report()
    {
        var r = Input.GetProperty("report");
        return new FeedbackReport
        {
            Id = Guid.Parse(r.GetProperty("id").GetString()!),
            Category = r.GetProperty("category").GetString()!,
            Message = r.GetProperty("message").GetString()!,
            ContactEmail = r.GetProperty("contactEmail").GetString(),
            Page = r.GetProperty("page").GetString(),
            ReporterId = r.GetProperty("reporterId").GetString(),
            UserAgent = r.GetProperty("userAgent").GetString(),
            Files = [.. r.GetProperty("files").EnumerateArray().Select(f =>
                new StoredFile(f.GetProperty("key").GetString()!, f.GetProperty("contentType").GetString()!, f.GetProperty("size").GetInt64()))],
            Status = r.GetProperty("status").GetString()!,
            CreatedAt = DateTimeOffset.Parse(r.GetProperty("createdAt").GetString()!, System.Globalization.CultureInfo.InvariantCulture),
        };
    }

    private static StatusChange Change()
    {
        var c = Input.GetProperty("statusChange");
        return new StatusChange(
            Report().Id,
            c.GetProperty("previousStatus").GetString()!,
            c.GetProperty("status").GetString()!,
            c.GetProperty("resolution").GetString(),
            DateTimeOffset.Parse(c.GetProperty("changedAt").GetString()!, System.Globalization.CultureInfo.InvariantCulture),
            c.GetProperty("sequence").GetInt32());
    }

    private static void AssertGolden(string name, string json) =>
        Assert.Equal(File.ReadAllBytes(Path.Combine(GoldenDir, name)), Encoding.UTF8.GetBytes(json));

    [Fact]
    public void Created_matches_the_golden_file_byte_for_byte() =>
        AssertGolden("report.created.json", ReportEvents.Created(Report(), Source));

    [Fact]
    public void Created_with_the_reply_email_matches_the_golden_file_byte_for_byte() =>
        AssertGolden("report.created.contact-email.json", ReportEvents.Created(Report(), Source, includeContactEmail: true));

    [Fact]
    public void Status_changed_matches_the_golden_file_byte_for_byte() =>
        AssertGolden("report.status_changed.json", ReportEvents.StatusChanged(Change(), Source));

    [Fact]
    public void Status_changed_with_actor_reason_and_links_matches_the_golden_file_byte_for_byte()
    {
        var d = Input.GetProperty("statusChangeDetails");
        var links = d.GetProperty("links").EnumerateArray().Select(l => new EventLink(l.GetProperty("rel").GetString()!, l.GetProperty("href").GetString()!)).ToList();
        var change = Change() with { Actor = d.GetProperty("actor").GetString(), Reason = d.GetProperty("reason").GetString(), Links = links };
        AssertGolden("report.status_changed.details.json", ReportEvents.StatusChanged(change, Source));
    }

    private static EventTraceContext Trace()
    {
        var t = Input.GetProperty("traceContext");
        return new EventTraceContext(t.GetProperty("traceparent").GetString()!, t.GetProperty("tracestate").GetString());
    }

    [Fact]
    public void Created_with_trace_context_matches_the_golden_file_byte_for_byte() =>
        AssertGolden("report.created.traced.json", ReportEvents.Created(Report(), Source, includeContactEmail: false, Trace()));

    [Fact]
    public void Status_changed_with_trace_context_matches_the_golden_file_byte_for_byte() =>
        AssertGolden("report.status_changed.traced.json", ReportEvents.StatusChanged(Change(), Source, Trace()));

    // A malformed value is dropped, never sent; tracestate means nothing without traceparent.
    [Theory]
    [InlineData("")]
    [InlineData("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")]
    [InlineData("00-00000000000000000000000000000000-00f067aa0ba902b7-01")]
    [InlineData("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01")]
    [InlineData("00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01")]
    [InlineData("00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01")]
    [InlineData("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra")]
    [InlineData(" 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")]
    [InlineData("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\n")] // .NET's $ would allow it
    public void A_malformed_traceparent_is_left_out_with_its_tracestate(string traceparent)
    {
        using var e = JsonDocument.Parse(ReportEvents.Created(Report(), Source, includeContactEmail: false, new EventTraceContext(traceparent, "congo=t61rcWkgMzE")));
        Assert.False(e.RootElement.TryGetProperty("traceparent", out _));
        Assert.False(e.RootElement.TryGetProperty("tracestate", out _));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("a=b\nc=d")]
    [InlineData("a=\u00e9")]
    public void A_bad_or_empty_tracestate_is_left_out_and_the_traceparent_kept(string? tracestate)
    {
        var good = Trace().TraceParent;
        foreach (var s in new[] { tracestate, new string('x', 513) })
        {
            using var e = JsonDocument.Parse(ReportEvents.Created(Report(), Source, includeContactEmail: false, new EventTraceContext(good, s)));
            Assert.Equal(good, e.RootElement.GetProperty("traceparent").GetString());
            Assert.False(e.RootElement.TryGetProperty("tracestate", out _));
        }
    }

    [Fact]
    public void The_id_is_report_type_sequence()
    {
        var id = Guid.Parse("3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e");
        Assert.Equal("3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e:dev.earful.report.status_changed.v1:7", ReportEvents.EventId(id, ReportEventTypes.StatusChanged, 7));
    }

    [Fact]
    public void Never_carries_the_user_agent_and_needs_a_source()
    {
        Assert.DoesNotContain("Mozilla", ReportEvents.Created(Report(), Source), StringComparison.Ordinal);
        Assert.Throws<ArgumentException>(() => ReportEvents.Created(Report(), ""));
    }

    [Fact]
    public void Escapes_lone_surrogates_and_control_characters_like_JSON_stringify()
    {
        var json = ReportEvents.Created(Report() with { Message = "a\ud800b\u001fc\u2028d" }, Source);
        Assert.Contains("\"message\":\"a\\ud800b\\u001fc\u2028d\"", json, StringComparison.Ordinal);
    }

    [Fact]
    public void Anonymizes_a_created_event_and_leaves_status_changes_alone()
    {
        var anonymized = JsonDocument.Parse(ReportEvents.Anonymize(ReportEvents.Created(Report(), Source, includeContactEmail: true))).RootElement.GetProperty("data");
        Assert.Equal(JsonValueKind.Null, anonymized.GetProperty("reporterId").ValueKind);
        Assert.Equal(JsonValueKind.Null, anonymized.GetProperty("contactEmail").ValueKind);
        Assert.Equal(0, anonymized.GetProperty("files").GetArrayLength());
        Assert.False(JsonDocument.Parse(ReportEvents.Anonymize(ReportEvents.Created(Report(), Source))).RootElement.GetProperty("data").TryGetProperty("contactEmail", out _));
        var status = ReportEvents.StatusChanged(Change(), Source);
        Assert.Equal(status, ReportEvents.Anonymize(status));
    }

    [Fact]
    public void Anonymizing_keeps_the_trace_context_as_typescript_and_docs_events_do()
    {
        // docs/events.md: only the reporter id, reply email and file keys are stripped. The result
        // is exactly the event of the same report without them, trace context in its place.
        var anonymized = ReportEvents.Anonymize(ReportEvents.Created(Report(), Source, includeContactEmail: false, Trace()));
        var expected = ReportEvents.Created(Report() with { ReporterId = null, Files = [] }, Source, includeContactEmail: false, Trace());
        Assert.Equal(expected, anonymized);
        Assert.Contains("\"traceparent\":", anonymized, StringComparison.Ordinal);
        Assert.Contains("\"tracestate\":", anonymized, StringComparison.Ordinal);
    }
}
