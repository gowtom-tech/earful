using System.Net;
using Earful.Discord;
using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Logging;

namespace Earful.Tests;

/// <summary>What <c>AddDiscordNotifier</c> registers: a client that never logs the webhook URL, with the timeout the host chose.</summary>
public class DiscordRegistrationTests
{
    // The URL is the credential: anyone holding it can post to the channel.
    private const string Webhook = "https://discord.com/api/webhooks/123/SECRET-TOKEN-abc";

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

    private sealed class Ok : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{}") });
    }

    private static ServiceProvider Build(Capture capture, Action<DiscordNotifierOptions> configure)
    {
        var services = new ServiceCollection();
        services.AddLogging(b => b.SetMinimumLevel(LogLevel.Trace).AddProvider(capture));
        services.AddEarful().AddStore(_ => new MemoryFeedbackStore()).AddDiscordNotifier(configure);
        services.ConfigureAll<HttpClientFactoryOptions>(o => o.HttpMessageHandlerBuilderActions.Add(b => b.PrimaryHandler = new Ok()));
        return services.BuildServiceProvider();
    }

    private static FeedbackNotification Notification() => new()
    {
        ReportId = Guid.NewGuid(),
        Title = "Acme feedback: bug",
        Category = "bug",
        Message = "x",
        CreatedAt = DateTimeOffset.UtcNow,
    };

    [Fact]
    public async Task Never_logs_the_webhook_url()
    {
        var capture = new Capture();
        await using var provider = Build(capture, o => o.WebhookUrl = Webhook);

        await provider.GetRequiredService<DiscordNotifier>().NotifyAsync(Notification(), TestContext.Current.CancellationToken);

        Assert.NotEmpty(capture.Lines);
        Assert.DoesNotContain(capture.Lines, l => l.Contains("SECRET-TOKEN", StringComparison.Ordinal) || l.Contains("/api/webhooks/", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Uses_the_timeout_the_host_chose()
    {
        await using var provider = Build(new Capture(), o => o.Timeout = TimeSpan.FromSeconds(60));

        var client = provider.GetRequiredService<IHttpClientFactory>().CreateClient(nameof(DiscordNotifier));

        Assert.Equal(TimeSpan.FromSeconds(60), client.Timeout);
    }

    [Fact]
    public void Times_out_after_30_seconds_by_default() =>
        Assert.Equal(TimeSpan.FromSeconds(30), new DiscordNotifierOptions().Timeout);
}
