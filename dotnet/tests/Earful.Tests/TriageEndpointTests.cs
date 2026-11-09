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
    private WebApplication? _app;

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private async Task<HttpClient> StartAsync(Action<TriageEndpointOptions> configure, bool events = false)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        var earful = builder.Services.AddEarful(o => o.Events.Source = "https://shop.example")
            .AddStore(_ => _store)
            .AddFileStore(_ => new MemoryFileStore())
            .UseDispatcher(InlineDispatcher.Instance);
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

    public async ValueTask DisposeAsync()
    {
        if (_app is not null)
            await _app.DisposeAsync();
        _app = null;
    }
}
