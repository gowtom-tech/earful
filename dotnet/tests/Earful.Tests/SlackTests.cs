using System.Net;
using System.Text.Json;
using Earful.Slack;
using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Logging;

namespace Earful.Tests;

/// <summary>The Slack notifier, as packages/slack/test/slack.test.ts checks it in TypeScript.</summary>
public class SlackTests
{
    // The URL is the credential: anyone holding it can post to the channel.
    private const string Hook = "https://hooks.slack.test/services/T000/B000/SECRET-TOKEN-abc";

    private static FeedbackNotification Notification(string message = "<!channel> & <https://evil.example|click>", int files = 1) => new()
    {
        ReportId = Guid.Parse("3f2b8c1d-0000-4000-8000-000000000001"),
        Title = "Acme feedback: bug",
        Category = "bug",
        Message = message,
        Page = "/x",
        ReplyPossible = false,
        CreatedAt = DateTimeOffset.UnixEpoch,
        Files = [.. Enumerable.Range(1, files).Select(i => new NotificationFile($"{i}.png", "image/png", [1], true))],
        FilesNote = files > 0 ? $"{files} picture" : null,
    };

    private static JsonElement Build(FeedbackNotification n) => JsonDocument.Parse(SlackPayload.Build(n)).RootElement;

    private static string[] FieldTexts(JsonElement body) =>
        [.. body.GetProperty("blocks")[2].GetProperty("fields").EnumerateArray().Select(f => f.GetProperty("text").GetString()!)];

    [Fact]
    public void Marks_every_mrkdwn_text_verbatim()
    {
        var body = Build(Notification(message: "@channel @here @everyone https://evil.example", files: 0));
        var blocks = body.GetProperty("blocks");
        JsonElement[] mrkdwn = [blocks[1].GetProperty("text"), .. blocks[2].GetProperty("fields").EnumerateArray()];
        Assert.All(mrkdwn, t =>
        {
            Assert.Equal("mrkdwn", t.GetProperty("type").GetString());
            Assert.True(t.GetProperty("verbatim").GetBoolean());
        });
    }

    [Fact]
    public void Never_cuts_a_character_in_half_when_capping()
    {
        var body = Build(Notification(message: new string('m', 2998) + "\U0001F600x", files: 0));
        Assert.Equal(new string('m', 2998) + "…", body.GetProperty("blocks")[1].GetProperty("text").GetProperty("text").GetString());
    }

    [Fact]
    public void Escapes_visitor_text_so_it_cannot_mention_or_link()
    {
        var body = Build(Notification());
        Assert.Equal("&lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;", body.GetProperty("blocks")[1].GetProperty("text").GetProperty("text").GetString());
        Assert.Equal("mrkdwn", body.GetProperty("blocks")[1].GetProperty("text").GetProperty("type").GetString());
        Assert.DoesNotContain("<!channel>", body.GetRawText(), StringComparison.Ordinal);
    }

    [Fact]
    public void Builds_a_header_a_message_and_the_shared_fields()
    {
        var body = Build(Notification(message: "hello", files: 0));
        Assert.Equal("Acme feedback: bug", body.GetProperty("text").GetString());
        var header = body.GetProperty("blocks")[0];
        Assert.Equal("header", header.GetProperty("type").GetString());
        Assert.Equal("plain_text", header.GetProperty("text").GetProperty("type").GetString());
        Assert.Equal("Acme feedback: bug", header.GetProperty("text").GetProperty("text").GetString());
        Assert.Equal(["*Page*\n/x", "*Reply possible*\nno email given", "*Ref*\n3f2b8c1d"], FieldTexts(body));
        Assert.All(body.GetProperty("blocks")[2].GetProperty("fields").EnumerateArray(), f => Assert.Equal("mrkdwn", f.GetProperty("type").GetString()));
    }

    [Fact]
    public void Says_files_are_not_shown()
    {
        Assert.Contains("*Attachments*\n1 not shown here (Slack webhooks cannot carry files)", FieldTexts(Build(Notification())));
    }

    [Fact]
    public void Caps_what_slack_would_refuse()
    {
        var body = Build(Notification(message: new string('m', 5000)) with { Title = new string('t', 200) });
        var header = body.GetProperty("blocks")[0].GetProperty("text").GetProperty("text").GetString()!;
        var message = body.GetProperty("blocks")[1].GetProperty("text").GetProperty("text").GetString()!;
        Assert.Equal(150, header.Length);
        Assert.EndsWith("…", header, StringComparison.Ordinal);
        Assert.Equal(3000, message.Length);
        Assert.EndsWith("…", message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Posts_json_to_the_webhook()
    {
        var handler = new FakeHandler(HttpStatusCode.OK);
        await new SlackNotifier(new HttpClient(handler), new SlackNotifierOptions { WebhookUrl = Hook }).NotifyAsync(Notification(), TestContext.Current.CancellationToken);
        var request = Assert.Single(handler.Requests);
        Assert.Equal(Hook, request.Url);
        Assert.StartsWith("application/json", request.ContentType, StringComparison.Ordinal);
        Assert.Equal("Acme feedback: bug", JsonDocument.Parse(request.Body).RootElement.GetProperty("text").GetString());
    }

    [Fact]
    public async Task Never_throws_and_skips_when_the_url_is_unset()
    {
        var down = new FakeHandler(null);
        await new SlackNotifier(new HttpClient(down), new SlackNotifierOptions { WebhookUrl = Hook }).NotifyAsync(Notification(), TestContext.Current.CancellationToken);
        Assert.Single(down.Requests);

        var refused = new FakeHandler(HttpStatusCode.InternalServerError);
        await new SlackNotifier(new HttpClient(refused), new SlackNotifierOptions { WebhookUrl = Hook }).NotifyAsync(Notification(), TestContext.Current.CancellationToken);
        Assert.Single(refused.Requests);

        var unset = new FakeHandler(HttpStatusCode.OK);
        await new SlackNotifier(new HttpClient(unset), new SlackNotifierOptions { WebhookUrl = "  " }).NotifyAsync(Notification(), TestContext.Current.CancellationToken);
        Assert.Empty(unset.Requests);
    }

    [Fact]
    public void Is_named_slack() =>
        Assert.Equal("slack", new SlackNotifier(new HttpClient(), new SlackNotifierOptions()).Name);

    [Fact]
    public async Task Registers_a_notifier_that_never_logs_the_webhook_url()
    {
        var capture = new Capture();
        var services = new ServiceCollection();
        services.AddLogging(b => b.SetMinimumLevel(LogLevel.Trace).AddProvider(capture));
        services.AddEarful().AddStore(_ => new MemoryFeedbackStore()).AddSlackNotifier(o => o.WebhookUrl = Hook);
        services.ConfigureAll<HttpClientFactoryOptions>(o => o.HttpMessageHandlerBuilderActions.Add(b => b.PrimaryHandler = new FakeHandler(HttpStatusCode.InternalServerError)));
        await using var provider = services.BuildServiceProvider();

        await provider.GetRequiredService<SlackNotifier>().NotifyAsync(Notification(), TestContext.Current.CancellationToken);

        Assert.Contains(provider.GetServices<INotifier>(), n => n.Name == "slack");
        Assert.NotEmpty(capture.Lines); // the refusal is logged as a warning
        Assert.DoesNotContain(capture.Lines, l => l.Contains("SECRET-TOKEN", StringComparison.Ordinal) || l.Contains("/services/", StringComparison.Ordinal));
    }

    [Fact]
    public void Times_out_after_10_seconds_by_default() =>
        Assert.Equal(TimeSpan.FromSeconds(10), new SlackNotifierOptions().Timeout);

    private sealed class Capture : ILoggerProvider
    {
        public List<string> Lines { get; } = [];
        public ILogger CreateLogger(string categoryName) => new Logger(this, categoryName);
        public void Dispose() { }

        private sealed class Logger(Capture capture, string category) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;
            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
            {
                lock (capture.Lines)
                    capture.Lines.Add($"{category}: {formatter(state, exception)}");
            }
        }
    }

    private sealed class FakeHandler(HttpStatusCode? answer) : HttpMessageHandler
    {
        public List<(string Url, string ContentType, string Body)> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
            Requests.Add((request.RequestUri!.ToString(), request.Content?.Headers.ContentType?.ToString() ?? "", body));
            if (answer is not { } status)
                throw new HttpRequestException("connection dropped");
            return new HttpResponseMessage(status);
        }
    }
}
