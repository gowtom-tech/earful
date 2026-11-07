using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using FeedbackRelay.AspNetCore;
using FeedbackRelay.Testing;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace FeedbackRelay.Tests;

/// <summary>The endpoint wired through AddFeedbackRelay, as a host app would. The contract suite covers the rest.</summary>
public sealed class EndpointTests : IAsyncDisposable
{
    private readonly MemoryFeedbackStore _store = new();
    private readonly RecordingNotifier _notifier = new();
    private WebApplication? _app;

    private async Task<HttpClient> StartAsync(Action<FeedbackRelayOptions>? configure = null, Action<FeedbackEndpointOptions>? endpoint = null)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddFeedbackRelay(configure)
            .AddStore(_ => _store)
            .AddFileStore(_ => new MemoryFileStore())
            .AddNotifier(_ => _notifier)
            .UseDispatcher(InlineDispatcher.Instance);
        _app = builder.Build();
        _app.MapFeedbackRelay("/api/feedback", endpoint);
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
        builder.Services.AddFeedbackRelay().AddStore(_ => new ThrowingStore()).AddNotifier(_ => _notifier).UseDispatcher(InlineDispatcher.Instance);
        _app = builder.Build();
        _app.MapFeedbackRelay("/api/feedback");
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
        builder.Services.AddFeedbackRelay();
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
