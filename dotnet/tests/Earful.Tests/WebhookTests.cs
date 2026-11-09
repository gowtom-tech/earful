using System.Net;
using Earful.Testing;
using Earful.Webhook;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;

namespace Earful.Tests;

public class StandardWebhooksTests
{
    // The test vector the Standard Webhooks reference libraries use.
    private const string Secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    private const string Id = "msg_p5jXN8AQM9LWM0D4loKWxJek";
    private const long Timestamp = 1614265330;
    private const string Body = "{\"test\": 2432232314}";
    private const string Signature = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";
    private static readonly DateTimeOffset Now = DateTimeOffset.FromUnixTimeSeconds(Timestamp);

    private static Func<string, string?> Headers(string? id = Id, string? timestamp = "1614265330", string? signature = Signature) =>
        name => name switch
        {
            "webhook-id" => id,
            "webhook-timestamp" => timestamp,
            "webhook-signature" => signature,
            _ => null,
        };

    [Fact]
    public void Signs_the_spec_test_vector() => Assert.Equal(Signature, StandardWebhooks.Sign(Secret, Id, Timestamp, Body));

    [Fact]
    public void Signs_with_or_without_the_whsec_prefix() =>
        Assert.Equal(Signature, StandardWebhooks.Sign(Secret["whsec_".Length..], Id, Timestamp, Body));

    [Fact]
    public void Verifies_the_spec_test_vector() => StandardWebhooks.Verify(Secret, Headers(), Body, Now);

    [Fact]
    public void Accepts_any_one_valid_signature_among_several() =>
        StandardWebhooks.Verify(Secret, Headers(signature: "v1,Zm9v " + Signature + " v2,bar"), Body, Now);

    [Theory]
    [InlineData("tampered body")]
    [InlineData("wrong signature")]
    [InlineData("missing id")]
    [InlineData("missing timestamp")]
    [InlineData("missing signature")]
    [InlineData("too old")]
    [InlineData("too new")]
    [InlineData("not a number")]
    [InlineData("past year 9999")]
    public void Refuses(string what)
    {
        var (headers, body, now) = what switch
        {
            "tampered body" => (Headers(), "{\"test\": 2432232315}", Now),
            "wrong signature" => (Headers(signature: "v1,Zm9vYmFy"), Body, Now),
            "missing id" => (Headers(id: null), Body, Now),
            "missing timestamp" => (Headers(timestamp: null), Body, Now),
            "missing signature" => (Headers(signature: null), Body, Now),
            "too old" => (Headers(), Body, Now.AddMinutes(6)),
            "too new" => (Headers(), Body, Now.AddMinutes(-6)),
            "past year 9999" => (Headers(timestamp: "253402300800"), Body, Now),
            _ => (Headers(timestamp: "soon"), Body, Now),
        };
        Assert.Throws<WebhookVerificationException>(() => StandardWebhooks.Verify(Secret, headers, body, now));
    }

    [Fact]
    public void Takes_a_custom_tolerance() =>
        StandardWebhooks.Verify(Secret, Headers(), Body, Now.AddMinutes(9), tolerance: TimeSpan.FromMinutes(10));

    [Theory]
    [InlineData("whsec_not base64!")]
    [InlineData("whsec_c2hvcnQ=")]
    [InlineData("")]
    public void Refuses_a_bad_secret(string secret) =>
        Assert.ThrowsAny<ArgumentException>(() => StandardWebhooks.Sign(secret, Id, Timestamp, Body));
}

public class WebhookPublisherTests
{
    private const string Secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private sealed class Receiver(params HttpStatusCode[] answers) : HttpMessageHandler
    {
        private int _calls;

        public List<(HttpRequestMessage Request, string Body)> Received { get; } = [];

        public TimeSpan Delay { get; init; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            await Task.Delay(Delay, cancellationToken);
            Received.Add((request, await request.Content!.ReadAsStringAsync(cancellationToken)));
            var status = answers.Length == 0 ? HttpStatusCode.OK : answers[Math.Min(_calls, answers.Length - 1)];
            _calls++;
            return new HttpResponseMessage(status);
        }
    }

    private static WebhookPublisher Publisher(Receiver receiver, TimeProvider? time = null, TimeSpan? timeout = null) =>
        new(new HttpClient(receiver), new WebhookPublisherOptions
        {
            Url = new Uri("https://hooks.example/earful"),
            Secret = Secret,
            Name = "agent",
            Timeout = timeout ?? TimeSpan.FromSeconds(10),
        }, time);

    private static OutboxEvent Event(string json = "{\"id\":\"r:dev.earful.report.created.v1:1\"}") =>
        new("r:dev.earful.report.created.v1:1", ReportEventTypes.Created, Guid.NewGuid(), json);

    private static string? Header(HttpRequestMessage request, string name) =>
        request.Headers.TryGetValues(name, out var values) ? values.Single() : null;

    [Fact]
    public async Task Posts_the_event_bytes_signed_per_Standard_Webhooks()
    {
        var time = new FakeTimeProvider(DateTimeOffset.FromUnixTimeSeconds(1_800_000_000));
        var receiver = new Receiver();
        var e = Event("{\"message\":\"café ☕\"}");
        await Publisher(receiver, time).PublishAsync(e, Ct);

        var (request, body) = Assert.Single(receiver.Received);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("https://hooks.example/earful", request.RequestUri!.ToString());
        Assert.Equal(e.Json, body);
        Assert.Equal("application/cloudevents+json", request.Content!.Headers.ContentType!.MediaType);
        Assert.Equal("utf-8", request.Content.Headers.ContentType.CharSet);
        Assert.Equal(e.Id, Header(request, "webhook-id"));
        Assert.Equal("1800000000", Header(request, "webhook-timestamp"));
        Assert.Equal(StandardWebhooks.Sign(Secret, e.Id, 1_800_000_000, e.Json), Header(request, "webhook-signature"));
        StandardWebhooks.Verify(Secret, name => Header(request, name), body, time.GetUtcNow());
    }

    [Fact]
    public async Task Counts_any_2xx_as_delivered_and_throws_otherwise()
    {
        await Publisher(new Receiver(HttpStatusCode.NoContent)).PublishAsync(Event(), Ct);
        await Publisher(new Receiver(HttpStatusCode.Accepted)).PublishAsync(Event(), Ct);
        var error = await Assert.ThrowsAsync<HttpRequestException>(() => Publisher(new Receiver(HttpStatusCode.InternalServerError)).PublishAsync(Event(), Ct));
        Assert.Contains("500", error.Message, StringComparison.Ordinal);
        await Assert.ThrowsAsync<HttpRequestException>(() => Publisher(new Receiver(HttpStatusCode.Found)).PublishAsync(Event(), Ct));
    }

    [Fact]
    public async Task Gives_up_after_the_timeout()
    {
        // The receiver never answers, so only the publisher's own timeout can end the request.
        var receiver = new Receiver { Delay = Timeout.InfiniteTimeSpan };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Publisher(receiver, timeout: TimeSpan.FromMilliseconds(100)).PublishAsync(Event(), CancellationToken.None));
    }

    [Theory]
    [InlineData("https://user:hunter2-secret@example.com/hook")]
    [InlineData("https://user@example.com/hook")]
    [InlineData("https://:hunter2-secret@example.com/")]
    public void Refuses_credentials_in_the_url_without_repeating_them(string url)
    {
        var http = new HttpClient(new Receiver());
        var error = Assert.ThrowsAny<ArgumentException>(() => new WebhookPublisher(http, new WebhookPublisherOptions { Url = new Uri(url), Secret = Secret }));
        Assert.Contains("credentials", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("hunter2", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("user", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Refuses_a_missing_or_relative_url_and_a_bad_secret()
    {
        var http = new HttpClient(new Receiver());
        Assert.ThrowsAny<ArgumentException>(() => new WebhookPublisher(http, new WebhookPublisherOptions { Secret = Secret }));
        Assert.ThrowsAny<ArgumentException>(() => new WebhookPublisher(http, new WebhookPublisherOptions { Url = new Uri("/hook", UriKind.Relative), Secret = Secret }));
        Assert.ThrowsAny<ArgumentException>(() => new WebhookPublisher(http, new WebhookPublisherOptions { Url = new Uri("ftp://x/"), Secret = Secret }));
        Assert.ThrowsAny<ArgumentException>(() => new WebhookPublisher(http, new WebhookPublisherOptions { Url = new Uri("https://x/") }));
        Assert.ThrowsAny<ArgumentException>(() => new WebhookPublisher(http, new WebhookPublisherOptions { Url = new Uri("https://x/"), Secret = "whsec_c2hvcnQ=" }));
    }

    [Fact]
    public void Takes_its_name_and_email_opt_in_from_the_options()
    {
        var publisher = new WebhookPublisher(new HttpClient(new Receiver()), new WebhookPublisherOptions
        {
            Url = new Uri("https://x/"),
            Secret = Secret,
            Name = "support-desk",
            IncludeContactEmail = true,
        });
        Assert.Equal("support-desk", publisher.Name);
        Assert.True(((IEventPublisher)publisher).IncludeContactEmail);
        Assert.Equal("webhook", new WebhookPublisherOptions().Name);
        Assert.False(new WebhookPublisherOptions().IncludeContactEmail);
    }

    [Fact]
    public async Task Is_retried_by_the_relay_after_a_500_and_delivered_on_the_200()
    {
        var time = new FakeTimeProvider(DateTimeOffset.UtcNow);
        var receiver = new Receiver(HttpStatusCode.InternalServerError, HttpStatusCode.OK);
        var publisher = Publisher(receiver, time);
        var raw = new MemoryFeedbackStore();
        var options = new EventOptions { Source = "https://shop.example", BackoffBase = TimeSpan.FromSeconds(10) };
        var store = EventingStore.Wrap(raw, [publisher], options, time);
        await store.SaveAsync(new FeedbackReport { Id = Guid.NewGuid(), Category = "bug", Message = "m", CreatedAt = time.GetUtcNow() }, Ct);
        using var relay = new EventRelay(store, [publisher], options, time);

        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["agent"].Failed);
        time.Advance(TimeSpan.FromSeconds(10));
        Assert.Equal(1, (await relay.RelayOnceAsync(Ct))["agent"].Delivered);
        time.Advance(TimeSpan.FromHours(1));
        Assert.Equal(0, (await relay.RelayOnceAsync(Ct))["agent"].Claimed);

        Assert.Equal(2, receiver.Received.Count);
        Assert.Equal(Header(receiver.Received[0].Request, "webhook-id"), Header(receiver.Received[1].Request, "webhook-id"));
        Assert.Equal(receiver.Received[0].Body, receiver.Received[1].Body);
        Assert.Equal(raw.Outbox.Values.Single().Payload, receiver.Received[1].Body);
    }

    [Fact]
    public void Registers_a_named_event_publisher()
    {
        var services = new ServiceCollection();
        services.AddEarful(o => o.Events.Source = "https://shop.example")
            .AddStore(_ => new MemoryFeedbackStore())
            .AddWebhookPublisher(o =>
            {
                o.Url = new Uri("https://hooks.example/a");
                o.Secret = Secret;
                o.Name = "agent";
            })
            .AddWebhookPublisher(o =>
            {
                o.Url = new Uri("https://hooks.example/b");
                o.Secret = Secret;
                o.Name = "desk";
                o.IncludeContactEmail = true;
            });
        using var sp = services.BuildServiceProvider();
        var publishers = sp.GetServices<IEventPublisher>().ToList();
        Assert.Equal(["agent", "desk"], publishers.Select(p => p.Name));
        Assert.All(publishers, p => Assert.IsType<WebhookPublisher>(p));
        Assert.Equal([false, true], publishers.Select(p => p.IncludeContactEmail));
    }
}
