using System.Diagnostics.Metrics;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Earful.AspNetCore;
using Earful.Testing;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace Earful.Tests;

/// <summary>
/// MapEarfulTriage wired through AddEarful. The HTTP behaviour is the contract suite's
/// (contract/suite/suite.mjs, "triage:"); these cover what a contract host cannot show.
/// </summary>
public sealed class TriageEndpointTests : IAsyncDisposable
{
    private readonly MemoryFeedbackStore _store = new();
    private readonly MemoryFileStore _files = new();
    private WebApplication? _app;

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private async Task<HttpClient> StartAsync(Action<TriageEndpointOptions> configure, bool events = false, bool files = true)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        var earful = builder.Services.AddEarful(o => o.Events.Source = "https://shop.example")
            .AddStore(_ => _store)
            .UseDispatcher(InlineDispatcher.Instance);
        if (files)
            earful.AddFileStore(_ => _files);
        if (events)
            earful.AddEventPublisher(_ => new RecordingPublisher("agent"));
        _app = builder.Build();
        _app.MapEarfulTriage("/api/triage", configure);
        await _app.StartAsync(Ct);
        return _app.GetTestClient();
    }

    private static FeedbackReport Report() => new()
    {
        Id = Guid.NewGuid(),
        Category = "bug",
        Message = "It broke",
        Files = [],
        CreatedAt = DateTimeOffset.UtcNow,
    };

    private static HttpRequestMessage Get(string path, string token) =>
        new(HttpMethod.Get, new Uri(path, UriKind.Relative)) { Headers = { Authorization = new AuthenticationHeaderValue("Bearer", token) } };

    [Fact]
    public async Task Refuses_to_map_without_a_token_so_the_api_is_never_open_by_accident()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() => StartAsync(_ => { }));
        await DisposeAsync();
        await Assert.ThrowsAsync<InvalidOperationException>(() => StartAsync(o => o.Tokens.Add(" ")));
    }

    [Fact]
    public async Task Accepts_any_of_its_tokens()
    {
        var client = await StartAsync(o =>
        {
            o.Tokens.Add("agent-token");
            o.Tokens.Add("owner-token");
        });
        foreach (var token in new[] { "agent-token", "owner-token" })
            Assert.Equal(HttpStatusCode.OK, (await client.SendAsync(Get("/api/triage/reports", token), Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.SendAsync(Get("/api/triage/reports", "agent-token-2"), Ct)).StatusCode);
    }

    [Fact]
    public async Task Puts_who_decided_why_and_the_links_on_the_status_changed_event()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"), events: true);
        var r = Report();
        await _store.SaveAsync(r, Ct);
        var body = JsonSerializer.Serialize(new
        {
            status = "in_progress",
            resolution = "draft PR opened",
            actor = "agent:devbox",
            reason = "A small, safe change",
            links = new[] { new { rel = "pull-request", href = "https://github.com/example/repo/pull/7" } },
        });
        var request = new HttpRequestMessage(HttpMethod.Post, new Uri($"/api/triage/reports/{r.Id}/status", UriKind.Relative))
        {
            Headers = { Authorization = new AuthenticationHeaderValue("Bearer", "t") },
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };

        var response = await client.SendAsync(request, Ct);

        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        var delivery = Assert.Single(_store.Outbox.Values, d => d.Entry.Type == ReportEventTypes.StatusChanged);
        var data = JsonDocument.Parse(delivery.Entry.Payload).RootElement.GetProperty("data");
        Assert.Equal("in_progress", data.GetProperty("status").GetString());
        Assert.Equal("agent:devbox", data.GetProperty("actor").GetString());
        Assert.Equal("A small, safe change", data.GetProperty("reason").GetString());
        Assert.Equal("https://github.com/example/repo/pull/7", data.GetProperty("links")[0].GetProperty("href").GetString());
    }

    private static HttpRequestMessage Post(string path, string body, string token = "t") =>
        new(HttpMethod.Post, new Uri(path, UriKind.Relative))
        {
            Headers = { Authorization = new AuthenticationHeaderValue("Bearer", token) },
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };

    // Decisions, for "how often does the agent act, decline, get overruled": by the status set and the
    // kind of actor (the part before ":"), both from fixed sets so a caller cannot mint series.
    [Fact]
    public async Task Counts_each_decision_by_status_and_actor_kind()
    {
        var seen = new List<(string? Status, string? Kind)>();
        using var meters = new MeterListener();
        meters.InstrumentPublished = (i, l) =>
        {
            if (i.Meter.Name == EarfulTelemetry.MeterName && i.Name == "earful.decisions")
                l.EnableMeasurementEvents(i);
        };
        meters.SetMeasurementEventCallback<long>((_, _, tags, _) =>
        {
            string? status = null, kind = null;
            foreach (var t in tags)
            {
                if (t.Key == "earful.report.status")
                    status = t.Value as string;
                if (t.Key == "earful.actor.kind")
                    kind = t.Value as string;
            }

            lock (seen)
                seen.Add((status, kind));
        });
        meters.Start();
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var r = await SavedAsync();
        foreach (var body in new object[]
        {
            new { status = "declined", actor = "agent:devbox", reason = "Out of scope" },
            new { status = "new", actor = "person:alex", reason = "Worth another look" },
            new { status = "addressed", actor = "Release Bot 3000" },
            new { status = "dismissed" },
        })
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, new Uri($"/api/triage/reports/{r.Id}/status", UriKind.Relative))
            {
                Headers = { Authorization = new AuthenticationHeaderValue("Bearer", "t") },
                Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json"),
            };
            Assert.Equal(HttpStatusCode.NoContent, (await client.SendAsync(request, Ct)).StatusCode);
        }

        List<(string? Status, string? Kind)> snapshot;
        lock (seen)
            snapshot = [.. seen];
        Assert.Contains(("declined", "agent"), snapshot);
        Assert.Contains(("new", "person"), snapshot);
        Assert.Contains(("addressed", "other"), snapshot); // an actor name without a kind: prefix
        Assert.Contains(("dismissed", "unknown"), snapshot); // no actor at all
    }

    private static async Task<JsonElement> JsonAsync(HttpResponseMessage response) =>
        JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken)).RootElement;

    private async Task<FeedbackReport> SavedAsync(Func<FeedbackReport, FeedbackReport>? change = null)
    {
        var report = (change ?? (r => r))(Report() with { ContactEmail = "private.person@example.com", Page = "/about" });
        await _store.SaveAsync(report, Ct);
        return report;
    }

    [Fact]
    public async Task Lists_newest_first_by_status_never_with_the_reply_email_and_never_cached()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var older = await SavedAsync(r => r with { CreatedAt = DateTimeOffset.UtcNow.AddHours(-1), Status = FeedbackStatus.Declined });
        var newer = await SavedAsync();

        var all = await client.SendAsync(Get("/api/triage/reports", "t"), Ct);
        Assert.Equal("nosniff", all.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("no-store", all.Headers.CacheControl?.ToString());
        var text = await all.Content.ReadAsStringAsync(Ct);
        Assert.DoesNotContain("private.person", text, StringComparison.Ordinal);
        var list = JsonDocument.Parse(text).RootElement;
        Assert.Equal([newer.Id.ToString("D"), older.Id.ToString("D")], list.EnumerateArray().Select(x => x.GetProperty("id").GetString()));
        Assert.True(list[0].GetProperty("replyPossible").GetBoolean());
        Assert.Equal(newer.Id.ToString("N")[..8], list[0].GetProperty("shortRef").GetString());

        var declined = await JsonAsync(await client.SendAsync(Get("/api/triage/reports?status=declined", "t"), Ct));
        Assert.Equal(older.Id.ToString("D"), Assert.Single(declined.EnumerateArray()).GetProperty("id").GetString());
        var one = await JsonAsync(await client.SendAsync(Get("/api/triage/reports?limit=1", "t"), Ct));
        Assert.Single(one.EnumerateArray());
    }

    [Theory]
    [InlineData("status=closed", "status")]
    [InlineData("limit=0", "limit")]
    [InlineData("limit=201", "limit")]
    [InlineData("limit=1e2", "limit")]
    [InlineData("limit=", "limit")]
    public async Task Refuses_a_bad_filter(string query, string field)
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var response = await client.SendAsync(Get($"/api/triage/reports?{query}", "t"), Ct);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        Assert.True((await JsonAsync(response)).GetProperty("errors").TryGetProperty(field, out _));
    }

    [Fact]
    public async Task Finds_by_id_or_short_ref_and_answers_404_otherwise()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var r = await SavedAsync();
        foreach (var reference in new[] { r.Id.ToString("D"), r.Id.ToString("N")[..8] })
            Assert.Equal("/about", (await JsonAsync(await client.SendAsync(Get($"/api/triage/reports/{reference}", "t"), Ct))).GetProperty("page").GetString());
        Assert.Equal(HttpStatusCode.NotFound, (await client.SendAsync(Get($"/api/triage/reports/{Guid.NewGuid()}", "t"), Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.SendAsync(Get("/api/triage/elsewhere/x", "t"), Ct)).StatusCode);
    }

    [Fact]
    public async Task Asks_for_a_bearer_token_before_saying_anything_and_takes_any_case_of_bearer()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var anonymous = await client.GetAsync(new Uri("/api/triage/elsewhere/x", UriKind.Relative), Ct);
        Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        Assert.Equal("Bearer", anonymous.Headers.WwwAuthenticate.Single().Scheme);
        var lower = new HttpRequestMessage(HttpMethod.Get, new Uri("/api/triage/reports", UriKind.Relative));
        lower.Headers.TryAddWithoutValidation("Authorization", "bearer t");
        Assert.Equal(HttpStatusCode.OK, (await client.SendAsync(lower, Ct)).StatusCode);
        var basic = new HttpRequestMessage(HttpMethod.Get, new Uri("/api/triage/reports", UriKind.Relative));
        basic.Headers.TryAddWithoutValidation("Authorization", "Basic dDp0");
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.SendAsync(basic, Ct)).StatusCode);
    }

    [Fact]
    public async Task Serves_files_as_sandboxed_downloads_named_by_position_only()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var id = Guid.NewGuid();
        var stored = await _files.SaveAsync(id, [new AcceptedFile(0, FileKind.Png, SampleFiles.Create(FileKind.Png, 300))], Ct);
        await _store.SaveAsync(Report() with { Id = id, Files = stored }, Ct);

        var response = await client.SendAsync(Get($"/api/triage/reports/{id}/files/1", "t"), Ct);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("image/png", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal("attachment; filename=\"1.png\"", response.Content.Headers.ContentDisposition?.ToString());
        Assert.Equal("default-src 'none'; sandbox", response.Headers.GetValues("Content-Security-Policy").Single());
        Assert.Equal(SampleFiles.Create(FileKind.Png, 300), await response.Content.ReadAsByteArrayAsync(Ct));
        foreach (var n in new[] { "0", "2", "x", "1e0" })
            Assert.Equal(HttpStatusCode.NotFound, (await client.SendAsync(Get($"/api/triage/reports/{id}/files/{n}", "t"), Ct)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.SendAsync(Get($"/api/triage/reports/{Guid.NewGuid()}/files/1", "t"), Ct)).StatusCode);
        await _files.DeleteAsync([stored[0].Key], Ct);
        Assert.Equal(HttpStatusCode.NotFound, (await client.SendAsync(Get($"/api/triage/reports/{id}/files/1", "t"), Ct)).StatusCode);
    }

    [Fact]
    public async Task Answers_404_for_files_when_there_is_no_file_store()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"), files: false);
        var r = await SavedAsync(x => x with { Files = [new StoredFile("k/1.png", "image/png", 3)] });
        Assert.Equal(HttpStatusCode.NotFound, (await client.SendAsync(Get($"/api/triage/reports/{r.Id}/files/1", "t"), Ct)).StatusCode);
    }

    [Theory]
    [InlineData("not json", "body")]
    [InlineData("[]", "body")]
    [InlineData("{}", "status")]
    [InlineData("""{"status":7}""", "status")]
    [InlineData("""{"status":"closed"}""", "status")]
    [InlineData("""{"status":"declined","resolution":5}""", "resolution")]
    [InlineData("""{"status":"declined","actor":""}""", "actor")]
    [InlineData("""{"status":"declined","reason":[]}""", "reason")]
    [InlineData("""{"status":"declined","links":{}}""", "links")]
    [InlineData("""{"status":"declined","links":[{"rel":"pr","href":"ftp://x.example/1"}]}""", "links[0]")]
    [InlineData("""{"status":"declined","links":[{"rel":"","href":"https://x.example/1"}]}""", "links[0]")]
    [InlineData("""{"status":"declined","links":["https://x.example/1"]}""", "links[0]")]
    public async Task Refuses_a_malformed_decision_before_looking_for_the_report(string body, string field)
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var response = await client.SendAsync(Post($"/api/triage/reports/{Guid.NewGuid()}/status", body), Ct);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.True((await JsonAsync(response)).GetProperty("errors").TryGetProperty(field, out _), field);
    }

    [Fact]
    public async Task Refuses_too_many_links_and_text_over_its_length()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var links = string.Join(",", Enumerable.Repeat("""{"rel":"pr","href":"https://x.example/1"}""", 11));
        Assert.Equal(HttpStatusCode.BadRequest, (await client.SendAsync(Post($"/api/triage/reports/{Guid.NewGuid()}/status", $$"""{"status":"new","links":[{{links}}]}"""), Ct)).StatusCode);
        var longResolution = JsonSerializer.Serialize(new { status = "declined", resolution = new string('x', 501) });
        Assert.Equal(HttpStatusCode.BadRequest, (await client.SendAsync(Post($"/api/triage/reports/{Guid.NewGuid()}/status", longResolution), Ct)).StatusCode);
    }

    [Fact]
    public async Task Refuses_a_body_over_64_kib_and_accepts_exactly_64_kib()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var r = await SavedAsync();
        const string prefix = """{"status":"declined"}""";
        var exact = prefix + new string(' ', 65_536 - prefix.Length);
        Assert.Equal(HttpStatusCode.NoContent, (await client.SendAsync(Post($"/api/triage/reports/{r.Id}/status", exact), Ct)).StatusCode);

        var over = prefix + new string(' ', 65_537 - prefix.Length);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await client.SendAsync(Post($"/api/triage/reports/{r.Id}/status", over), Ct)).StatusCode);
    }

    [Fact]
    public async Task Records_a_decision_and_reopens_it()
    {
        var client = await StartAsync(o => o.Tokens.Add("t"));
        var r = await SavedAsync();
        Assert.Equal(HttpStatusCode.NotFound, (await client.SendAsync(Post($"/api/triage/reports/{Guid.NewGuid()}/status", """{"status":"declined"}"""), Ct)).StatusCode);

        Assert.Equal(HttpStatusCode.NoContent, (await client.SendAsync(Post($"/api/triage/reports/{r.Id.ToString("N")[..8]}/status", """{"status":"declined","resolution":"not worth doing","actor":null,"links":null}"""), Ct)).StatusCode);
        var declined = await _store.FindAsync(r.Id.ToString(), Ct);
        Assert.Equal((FeedbackStatus.Declined, "not worth doing"), (declined!.Status, declined.Resolution));
        Assert.NotNull(declined.ResolvedAt);

        Assert.Equal(HttpStatusCode.NoContent, (await client.SendAsync(Post($"/api/triage/reports/{r.Id}/status", """{"status":"new","actor":"person:owner"}"""), Ct)).StatusCode);
        Assert.Null((await _store.FindAsync(r.Id.ToString(), Ct))!.ResolvedAt);
    }

    public async ValueTask DisposeAsync()
    {
        if (_app is not null)
            await _app.DisposeAsync();
        _app = null;
    }
}
