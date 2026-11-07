using System.Net;
using System.Text;
using System.Text.Json;
using FeedbackRelay.Discord;

namespace FeedbackRelay.Tests;

public class DiscordPayloadTests
{
    private static FeedbackNotification Notification(string message = "<@123> @everyone look", int files = 0) => new()
    {
        ReportId = Guid.Parse("3f2b8c1d-0000-4000-8000-000000000001"),
        Title = "Acme feedback: bug",
        Category = "bug",
        Message = message,
        Page = "/checkout",
        ReplyPossible = true,
        CreatedAt = new DateTimeOffset(2026, 11, 7, 10, 0, 0, TimeSpan.Zero),
        Files = [.. Enumerable.Range(1, files).Select(i => new NotificationFile(i == 3 ? "3.webm" : $"{i}.png", i == 3 ? "video/webm" : "image/png", [1, 2, 3], i != 3))],
        FilesNote = files > 0 ? $"{files} files" : null,
    };

    private static JsonElement Build(FeedbackNotification n, Action<DiscordNotifierOptions>? configure = null)
    {
        var options = new DiscordNotifierOptions();
        configure?.Invoke(options);
        return JsonDocument.Parse(DiscordPayload.Build(n, options)).RootElement;
    }

    [Fact]
    public void Puts_visitor_text_only_in_the_embed_and_never_pings_by_default()
    {
        var body = Build(Notification());
        Assert.False(body.TryGetProperty("content", out _));
        Assert.Empty(body.GetProperty("allowed_mentions").GetProperty("parse").EnumerateArray());
        var embed = body.GetProperty("embeds")[0];
        Assert.Equal("<@123> @everyone look", embed.GetProperty("description").GetString());
        Assert.Equal("🐛 Acme feedback: bug", embed.GetProperty("title").GetString());
        Assert.Equal(0xEF4444, embed.GetProperty("color").GetInt32());
        Assert.Equal("#3f2b8c1d", embed.GetProperty("footer").GetProperty("text").GetString());
    }

    [Fact]
    public void Pings_everyone_only_with_fixed_content()
    {
        var body = Build(Notification(), o => o.MentionEveryone = true);
        Assert.Equal("@everyone", body.GetProperty("content").GetString());
        Assert.Equal(["everyone"], body.GetProperty("allowed_mentions").GetProperty("parse").EnumerateArray().Select(e => e.GetString()));
    }

    [Fact]
    public void Shows_the_first_picture_and_lists_every_file()
    {
        var body = Build(Notification(files: 3));
        Assert.Equal("attachment://1.png", body.GetProperty("embeds")[0].GetProperty("image").GetProperty("url").GetString());
        Assert.Equal(["1.png", "2.png", "3.webm"], body.GetProperty("attachments").EnumerateArray().Select(a => a.GetProperty("filename").GetString()));
    }

    [Fact]
    public void Caps_every_part_at_discord_limits()
    {
        var body = Build(Notification(message: new string('m', 5000)) with { Title = new string('t', 300), Page = new string('p', 2000) });
        var embed = body.GetProperty("embeds")[0];
        Assert.Equal(4000, embed.GetProperty("description").GetString()!.Length);
        Assert.Equal(256, embed.GetProperty("title").GetString()!.Length);
        Assert.All(embed.GetProperty("fields").EnumerateArray(), f => Assert.True(f.GetProperty("value").GetString()!.Length <= 1024));
    }
}

public class DiscordNotifierTests
{
    private const string Hook = "https://discord.test/api/webhooks/1/secret";

    private static FeedbackNotification WithPicture() => new()
    {
        ReportId = Guid.NewGuid(),
        Title = "Feedback: bug",
        Category = "bug",
        Message = "see picture",
        ReplyPossible = true,
        CreatedAt = DateTimeOffset.UtcNow,
        Files = [new NotificationFile("1.png", "image/png", [1, 2, 3], true)],
        FilesNote = "1 picture",
    };

    [Fact]
    public async Task Uploads_files_as_multipart_with_wait_true()
    {
        var handler = new FakeHandler(HttpStatusCode.OK);
        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook }).NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);
        var request = Assert.Single(handler.Requests);
        Assert.Equal(Hook + "?wait=true", request.Url);
        Assert.StartsWith("multipart/form-data", request.ContentType, StringComparison.Ordinal);
        Assert.Contains("name=payload_json", request.Body, StringComparison.Ordinal);
        Assert.Contains("name=\"files[0]\"; filename=1.png", request.Body, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(HttpStatusCode.RequestEntityTooLarge)]
    [InlineData(HttpStatusCode.InternalServerError)]
    [InlineData(HttpStatusCode.TooManyRequests)]
    public async Task Falls_back_to_text_when_the_upload_is_refused(HttpStatusCode status)
    {
        var handler = new FakeHandler(status, HttpStatusCode.OK);
        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook, MaxRetryWait = TimeSpan.FromMilliseconds(10) })
            .NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);
        Assert.Equal(2, handler.Requests.Count);
        var fallback = handler.Requests[1];
        Assert.StartsWith("application/json", fallback.ContentType, StringComparison.Ordinal);
        Assert.Contains("not shown here", fallback.Body, StringComparison.Ordinal);
        Assert.DoesNotContain("attachment://", fallback.Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Falls_back_to_text_when_the_connection_drops()
    {
        var handler = new FakeHandler(null, HttpStatusCode.OK);
        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook }).NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task Never_throws_and_skips_without_a_url()
    {
        var down = new FakeHandler(null, null);
        await new DiscordNotifier(new HttpClient(down), new DiscordNotifierOptions { WebhookUrl = Hook }).NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);
        var unset = new FakeHandler(HttpStatusCode.OK);
        await new DiscordNotifier(new HttpClient(unset), new DiscordNotifierOptions()).NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);
        Assert.Empty(unset.Requests);
    }

    private sealed class FakeHandler(params HttpStatusCode?[] answers) : HttpMessageHandler
    {
        public List<(string Url, string ContentType, string Body)> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
            Requests.Add((request.RequestUri!.ToString(), request.Content?.Headers.ContentType?.ToString() ?? "", body));
            var answer = answers[Math.Min(Requests.Count - 1, answers.Length - 1)];
            if (answer is not { } status)
                throw new HttpRequestException("connection dropped");
            var response = new HttpResponseMessage(status) { Content = new StringContent("{\"attachments\":[{\"id\":\"1\"}]}", Encoding.UTF8, "application/json") };
            if (status == HttpStatusCode.TooManyRequests)
                response.Headers.RetryAfter = new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.FromSeconds(30));
            return response;
        }
    }
}
