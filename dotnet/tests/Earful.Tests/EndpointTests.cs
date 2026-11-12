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

/// <summary>The endpoint wired through AddEarful, as a host app would. The contract suite covers the rest.</summary>
public sealed class EndpointTests : IAsyncDisposable
{
    private readonly MemoryFeedbackStore _store = new();
    private readonly RecordingNotifier _notifier = new();
    private WebApplication? _app;

    private async Task<HttpClient> StartAsync(
        Action<EarfulOptions>? configure = null, Action<FeedbackEndpointOptions>? endpoint = null, System.Net.IPAddress? visitorIp = null)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddEarful(configure)
            .AddStore(_ => _store)
            .AddFileStore(_ => new MemoryFileStore())
            .AddNotifier(_ => _notifier)
            .UseDispatcher(InlineDispatcher.Instance);
        _app = builder.Build();
        if (visitorIp is not null)
        {
            // The test server has no socket, so no remote address: give every request one.
            _app.Use((context, next) =>
            {
                context.Connection.RemoteIpAddress = visitorIp;
                return next(context);
            });
        }
        _app.MapEarful("/api/feedback", endpoint);
        await _app.StartAsync(TestContext.Current.CancellationToken);
        return _app.GetTestClient();
    }

    private static StringContent Json(object body) => new(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json");

    [Fact]
    public async Task Accepts_json_and_multipart_through_dependency_injection()
    {
        var client = await StartAsync();
        var ct = TestContext.Current.CancellationToken;
        var json = await client.PostAsync(new Uri("/api/feedback", UriKind.Relative), Json(new { message = "hello", category = "idea" }), ct);
        Assert.Equal(HttpStatusCode.Accepted, json.StatusCode);
        Assert.Equal("nosniff", json.Headers.GetValues("X-Content-Type-Options").Single());

        using var form = new MultipartFormDataContent { { new StringContent("with a picture"), "message" } };
        var picture = new ByteArrayContent(SampleFiles.Create(FileKind.Png, 500));
        picture.Headers.ContentType = new MediaTypeHeaderValue("application/pdf");
        form.Add(picture, "files", "visitor.pdf");
        var multipart = await client.PostAsync(new Uri("/api/feedback", UriKind.Relative), form, ct);
        Assert.Equal(HttpStatusCode.Accepted, multipart.StatusCode);
        var id = JsonDocument.Parse(await multipart.Content.ReadAsStringAsync(ct)).RootElement.GetProperty("id").GetGuid();
        Assert.Equal([new StoredFile($"{id}/1.png", "image/png", 500)], _store.Reports[id].Files);
        Assert.Equal(2, _notifier.Notifications.Count);
    }

    private sealed class IpRecordingVerifier : IFeedbackChallengeVerifier
    {
        public List<string?> RemoteIps { get; } = [];

        public Task<bool> VerifyAsync(string token, string? remoteIp, CancellationToken cancellationToken = default)
        {
            RemoteIps.Add(remoteIp);
            return Task.FromResult(true);
        }
    }

    [Fact]
    public async Task The_visitors_ip_reaches_the_challenge_verifier_only_when_the_host_asks()
    {
        var ct = TestContext.Current.CancellationToken;
        var verifier = new IpRecordingVerifier();
        var service = new FeedbackService(_store, [_notifier], InlineDispatcher.Instance, new FeedbackServiceOptions { Challenge = verifier });
        string? hostIp = null;
        var client = await StartAsync(endpoint: o =>
        {
            o.Service = service;
            o.RemoteIp = _ => hostIp;
        }, visitorIp: System.Net.IPAddress.Parse("198.51.100.1"));
        var send = () => client.PostAsync(new Uri("/api/feedback", UriKind.Relative), Json(new { message = "hi", challengeToken = "t" }), ct);

        Assert.Equal(HttpStatusCode.Accepted, (await send()).StatusCode);
        hostIp = "203.0.113.7";
        Assert.Equal(HttpStatusCode.Accepted, (await send()).StatusCode);
        Assert.Equal([null, "203.0.113.7"], verifier.RemoteIps);
    }

    [Fact]
    public async Task Without_a_remote_ip_option_no_ip_reaches_the_challenge_verifier()
    {
        var ct = TestContext.Current.CancellationToken;
        var verifier = new IpRecordingVerifier();
        var service = new FeedbackService(_store, [_notifier], InlineDispatcher.Instance, new FeedbackServiceOptions { Challenge = verifier });
        var client = await StartAsync(endpoint: o => o.Service = service, visitorIp: System.Net.IPAddress.Parse("198.51.100.1"));

        var response = await client.PostAsync(new Uri("/api/feedback", UriKind.Relative), Json(new { message = "hi", challengeToken = "t" }), ct);

        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.Equal([null], verifier.RemoteIps);
    }

    [Theory]
    [InlineData("multipart/form-data; boundary=\"x")]
    [InlineData("multipart/form-data")]
    [InlineData("multipart/form-data; boundary=")]
    public async Task A_malformed_multipart_header_is_a_400_with_problem_details(string contentType)
    {
        var client = await StartAsync();
        var ct = TestContext.Current.CancellationToken;
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri("/api/feedback", UriKind.Relative))
        {
            Content = new ByteArrayContent(Encoding.UTF8.GetBytes("--x\r\nContent-Disposition: form-data; name=\"message\"\r\n\r\nhi\r\n--x--\r\n")),
        };
        request.Content.Headers.TryAddWithoutValidation("Content-Type", contentType);

        var response = await client.SendAsync(request, ct);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        Assert.True(JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct)).RootElement.GetProperty("errors").TryGetProperty("request", out _));
        Assert.Empty(_store.Reports);
    }

    [Fact]
    public async Task RateLimitEnabled_false_turns_the_built_in_limiter_off()
    {
        var client = await StartAsync(o => { o.RateLimitEnabled = false; o.RateLimitCapacity = 1; o.RateLimitRefillPerSecond = 0.0001; });
        var ct = TestContext.Current.CancellationToken;
        for (var i = 0; i < 3; i++)
        {
            var response = await client.PostAsync(new Uri("/api/feedback", UriKind.Relative), Json(new { message = $"report {i}" }), ct);
            Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        }
    }

    [Fact]
    public async Task Rate_limits_the_whole_endpoint_by_default()
    {
        var client = await StartAsync();
        var statuses = new List<HttpStatusCode>();
        for (var i = 0; i < 11; i++)
            statuses.Add((await client.PostAsync(new Uri("/api/feedback", UriKind.Relative), Json(new { message = $"m{i}" }), TestContext.Current.CancellationToken)).StatusCode);
        Assert.Equal(10, statuses.Count(s => s == HttpStatusCode.Accepted));
        Assert.Equal(HttpStatusCode.TooManyRequests, statuses[^1]);
    }

    [Fact]
    public async Task Each_endpoint_has_its_own_rate_limit_buckets()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddEarful(o => { o.RateLimitCapacity = 1; o.RateLimitRefillPerSecond = 0.0001; })
            .AddStore(_ => _store)
            .AddFileStore(_ => new MemoryFileStore())
            .AddNotifier(_ => _notifier)
            .UseDispatcher(InlineDispatcher.Instance);
        _app = builder.Build();
        _app.MapEarful("/a", e => e.EndpointName = "A");
        _app.MapEarful("/b", e => e.EndpointName = "B");
        var ct = TestContext.Current.CancellationToken;
        await _app.StartAsync(ct);
        var client = _app.GetTestClient();
        var post = (string path) => client.PostAsync(new Uri(path, UriKind.Relative), Json(new { message = "hi" }), ct);

        Assert.Equal(HttpStatusCode.Accepted, (await post("/a")).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await post("/a")).StatusCode);
        Assert.Equal(HttpStatusCode.Accepted, (await post("/b")).StatusCode);
    }

    [Fact]
    public async Task Takes_identity_from_the_host_and_the_user_agent_only_when_asked()
    {
        var client = await StartAsync(o => o.RateLimitEnabled = false, e =>
        {
            e.Identify = _ => ValueTask.FromResult<SubmissionContext?>(new SubmissionContext { ReporterId = "u-42", ReporterLabel = "ada" });
            e.StoreUserAgent = true;
        });
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/feedback") { Content = Json(new { message = "x", reporterId = "forged" }) };
        request.Headers.UserAgent.ParseAdd("TestAgent/1.0");
        var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
        var id = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken)).RootElement.GetProperty("id").GetGuid();
        Assert.Equal(("u-42", "TestAgent/1.0"), (_store.Reports[id].ReporterId, _store.Reports[id].UserAgent));
        Assert.Equal("ada", Assert.Single(_notifier.Notifications).ReporterLabel);
    }

    [Fact]
    public async Task Answers_500_when_the_store_fails()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddEarful().AddStore(_ => new ThrowingStore()).AddNotifier(_ => _notifier).UseDispatcher(InlineDispatcher.Instance);
        _app = builder.Build();
        _app.MapEarful("/api/feedback");
        await _app.StartAsync(TestContext.Current.CancellationToken);
        var response = await _app.GetTestClient().PostAsync(new Uri("/api/feedback", UriKind.Relative), Json(new { message = "x" }), TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.InternalServerError, response.StatusCode);
        Assert.Empty(_notifier.Notifications);
    }

    [Fact]
    public async Task Refuses_to_start_without_a_store()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddEarful();
        _app = builder.Build();
        Assert.Contains("needs a report store", Assert.Throws<InvalidOperationException>(() => _app.Services.GetRequiredService<FeedbackService>()).Message,
            StringComparison.Ordinal);
    }

    public async ValueTask DisposeAsync()
    {
        if (_app is not null)
            await _app.DisposeAsync();
    }

    private sealed class ThrowingStore : IFeedbackStore
    {
        public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default) => throw new InvalidOperationException("db down");
    }
}
