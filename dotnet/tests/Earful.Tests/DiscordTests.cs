using Microsoft.Extensions.Logging;
using System.Net;
using System.Text;
using System.Text.Json;
using Earful.Discord;

namespace Earful.Tests;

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
        Assert.Equal("\\<@123\\> @everyone look", embed.GetProperty("description").GetString());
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

    [Fact]
    public void Escapes_Discord_markdown_in_visitor_text()
    {
        var msg = "[Rotate your key](https://evil.example) # URGENT **now** __u__ ~~s~~ `c` ||spoiler|| > q - item <@&42> \\x";
        var page = "/checkout\n[Admin](https://evil.example/admin)";
        var body = Build(Notification(message: msg) with { Page = page });
        var embed = body.GetProperty("embeds")[0];
        var description = embed.GetProperty("description").GetString()!;
        Assert.Equal("\\[Rotate your key\\]\\(https://evil.example\\) \\# URGENT \\*\\*now\\*\\* \\_\\_u\\_\\_ \\~\\~s\\~\\~ \\`c\\` \\|\\|spoiler\\|\\| \\> q \\- item \\<@&42\\> \\\\x",
            description);
        var pageField = embed.GetProperty("fields").EnumerateArray().First(f => f.GetProperty("name").GetString() == "Page");
        Assert.Equal("/checkout\n\\[Admin\\]\\(https://evil.example/admin\\)", pageField.GetProperty("value").GetString());
    }

    [Fact]
    public void Never_cuts_a_character_in_half_when_capping()
    {
        var body = Build(Notification(message: new string('m', 3998) + "\U0001F600x"));
        var description = body.GetProperty("embeds")[0].GetProperty("description").GetString()!;
        Assert.Equal(new string('m', 3998) + "…", description);
    }

    [Fact]
    public void Only_escapes_visitor_fields_not_field_names_or_other_fields()
    {
        var body = Build(Notification(message: "hello"));
        var embed = body.GetProperty("embeds")[0];
        var fields = embed.GetProperty("fields").EnumerateArray().ToList();
        var pageField = fields.First(f => f.GetProperty("name").GetString() == "Page");
        Assert.Equal("Page", pageField.GetProperty("name").GetString());
        Assert.Equal("/checkout", pageField.GetProperty("value").GetString());
        var replyField = fields.First(f => f.GetProperty("name").GetString() == "Reply possible");
        Assert.Equal("yes, email stored", replyField.GetProperty("value").GetString());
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
    public async Task Fallback_after_upload_throws_carrying_no_everyone()
    {
        var handler = new FailingUpload(_ => throw new HttpRequestException("socket hang up"));
        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook, MentionEveryone = true })
            .NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);
        var fallback = handler.Requests[1];
        var body = JsonDocument.Parse(fallback.Body).RootElement;
        Assert.False(body.TryGetProperty("content", out _));
        Assert.Empty(body.GetProperty("allowed_mentions").GetProperty("parse").EnumerateArray());
    }

    [Fact]
    public async Task Fallback_after_refusal_keeps_pinging()
    {
        var handler = new FakeHandler(HttpStatusCode.RequestEntityTooLarge, HttpStatusCode.OK);
        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook, MentionEveryone = true, MaxRetryWait = TimeSpan.FromMilliseconds(10) })
            .NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);
        var fallback = handler.Requests[1];
        var body = JsonDocument.Parse(fallback.Body).RootElement;
        Assert.Equal("@everyone", body.GetProperty("content").GetString());
        Assert.Equal(["everyone"], body.GetProperty("allowed_mentions").GetProperty("parse").EnumerateArray().Select(e => e.GetString()));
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

    /// <summary>The upload with files fails the given way; every JSON post succeeds.</summary>
    private sealed class FailingUpload(Func<CancellationToken, Task> upload) : HttpMessageHandler
    {
        public int Uploads;
        public int TextPosts;
        public List<(string Url, string ContentType, string Body)> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
            Requests.Add((request.RequestUri!.ToString(), request.Content?.Headers.ContentType?.ToString() ?? "", body));
            if (request.Content is MultipartFormDataContent)
            {
                Interlocked.Increment(ref Uploads);
                await upload(cancellationToken);
            }
            else
            {
                Interlocked.Increment(ref TextPosts);
            }

            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{}") };
        }
    }

    [Fact]
    public async Task An_upload_that_hangs_until_the_client_times_out_still_posts_the_text_once()
    {
        var handler = new FailingUpload(ct => Task.Delay(Timeout.Infinite, ct));
        var http = new HttpClient(handler) { Timeout = TimeSpan.FromMilliseconds(200) };

        await new DiscordNotifier(http, new DiscordNotifierOptions { WebhookUrl = Hook }).NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);

        Assert.Equal(1, handler.Uploads);
        Assert.Equal(1, handler.TextPosts);
    }

    /// <summary>e.g. a resilience pipeline's own timeout (Polly's TimeoutRejectedException), which is no HttpRequestException.</summary>
    private sealed class PipelineTimeoutException() : Exception("The operation didn't complete within the allowed timeout.");

    [Fact]
    public async Task An_upload_that_throws_anything_still_posts_the_text_once()
    {
        var handler = new FailingUpload(_ => throw new PipelineTimeoutException());

        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook }).NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);

        Assert.Equal(1, handler.Uploads);
        Assert.Equal(1, handler.TextPosts);
    }

    [Fact]
    public async Task The_text_post_has_its_own_time_even_when_the_upload_used_up_the_callers()
    {
        // The upload hangs past the caller's whole notification budget: the text still goes, once.
        var handler = new FailingUpload(ct => Task.Delay(Timeout.Infinite, ct));
        var http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(30) };
        using var budget = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));

        await new DiscordNotifier(http, new DiscordNotifierOptions { WebhookUrl = Hook }).NotifyAsync(WithPicture(), budget.Token);

        Assert.Equal(1, handler.Uploads);
        Assert.Equal(1, handler.TextPosts);
    }

    [Fact]
    public async Task A_cancelled_caller_gets_no_upload_and_no_text()
    {
        var handler = new FailingUpload(_ => Task.CompletedTask);
        using var cancelled = new CancellationTokenSource();
        await cancelled.CancelAsync();

        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook }).NotifyAsync(WithPicture(), cancelled.Token);

        Assert.Equal(0, handler.TextPosts);
    }

    [Fact]
    public async Task A_picture_shown_inside_the_embed_counts_as_attached()
    {
        // Discord moves a file the embed shows (attachment://1.png) out of the message's attachment list
        // and into the embed's image, on its CDN: the echo has "attachments":[] and the picture is there.
        const string echo = "{\"mention_everyone\":true,\"attachments\":[],\"embeds\":[{\"image\":{\"url\":\"https://cdn.discordapp.com/attachments/1/2/1.png\"}}]}";
        var handler = new EchoHandler(echo);
        var logger = new ListLogger();

        await new DiscordNotifier(new HttpClient(handler), new DiscordNotifierOptions { WebhookUrl = Hook, MentionEveryone = true }, logger)
            .NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);

        Assert.Contains(logger.Lines, l => l.Level == LogLevel.Information && l.Message.Contains("delivered", StringComparison.Ordinal));
        Assert.DoesNotContain(logger.Lines, l => l.Message.Contains("incomplete", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_picture_missing_from_both_the_embed_and_the_attachments_is_reported()
    {
        const string echo = "{\"mention_everyone\":true,\"attachments\":[],\"embeds\":[{\"title\":\"Feedback: bug\"}]}";
        var logger = new ListLogger();

        await new DiscordNotifier(new HttpClient(new EchoHandler(echo)), new DiscordNotifierOptions { WebhookUrl = Hook, MentionEveryone = true }, logger)
            .NotifyAsync(WithPicture(), TestContext.Current.CancellationToken);

        Assert.Contains(logger.Lines, l => l.Level == LogLevel.Warning && l.Message.Contains("incomplete", StringComparison.Ordinal));
    }

    private sealed class EchoHandler(string echo) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(echo, Encoding.UTF8, "application/json") });
    }

    private sealed class ListLogger : ILogger<DiscordNotifier>
    {
        public List<(LogLevel Level, string Message)> Lines { get; } = [];

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            Lines.Add((logLevel, formatter(state, exception)));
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
