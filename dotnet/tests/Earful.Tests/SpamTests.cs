using System.Net;
using System.Text;
using Earful.Testing;

namespace Earful.Tests;

/// <summary>
/// Spam protection (docs/spam.md): the honeypot and the human check at the service level, so every
/// way in gets them, and the Turnstile verifier. The HTTP side is in the contract suite.
/// </summary>
public sealed class SpamTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;
    private readonly MemoryFeedbackStore _store = new();
    private readonly RecordingNotifier _notifier = new();

    private FeedbackService Service(IFeedbackChallengeVerifier? challenge = null) =>
        new(_store, [_notifier], InlineDispatcher.Instance, new FeedbackServiceOptions { Challenge = challenge });

    private sealed class Verifier(Func<string, string?, bool> answer) : IFeedbackChallengeVerifier
    {
        public List<(string Token, string? RemoteIp)> Calls { get; } = [];

        public Task<bool> VerifyAsync(string token, string? remoteIp, CancellationToken cancellationToken = default)
        {
            Calls.Add((token, remoteIp));
            return Task.FromResult(answer(token, remoteIp));
        }
    }

    [Fact]
    public async Task A_filled_honeypot_gets_a_success_with_a_made_up_id_and_nothing_is_stored_or_notified()
    {
        var result = await Service().SubmitAsync(new RawSubmission { Message = "Cheap followers", Website = "https://spam.example" }, cancellationToken: Ct);
        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;
        Assert.Null(await _store.FindAsync(id.ToString("D"), Ct));
        Assert.Empty(_notifier.Notifications);
    }

    [Fact]
    public async Task The_honeypot_is_decided_before_the_human_check_and_whitespace_is_empty()
    {
        var verifier = new Verifier((_, _) => true);
        Assert.IsType<SubmitResult.Accepted>(await Service(verifier).SubmitAsync(new RawSubmission { Message = "x", Website = "y" }, cancellationToken: Ct));
        Assert.Empty(verifier.Calls);
        var real = Assert.IsType<SubmitResult.Accepted>(await Service().SubmitAsync(new RawSubmission { Message = "Real", Website = "   " }, cancellationToken: Ct));
        Assert.NotNull(await _store.FindAsync(real.Id.ToString("D"), Ct));
    }

    [Fact]
    public async Task The_human_check_asks_with_the_token_and_address_and_refuses_what_it_refuses()
    {
        var verifier = new Verifier((token, _) => token == "pass");
        var refused = await Service(verifier).SubmitAsync(new RawSubmission { Message = "hi", ChallengeToken = "nope" }, new SubmissionContext { RemoteIp = "203.0.113.7" }, Ct);
        var errors = Assert.IsType<SubmitResult.Invalid>(refused).Errors;
        Assert.Equal(["Please confirm you're a person and try again."], errors["challenge"]);
        Assert.Equal([("nope", (string?)"203.0.113.7")], verifier.Calls);
        var ok = Assert.IsType<SubmitResult.Accepted>(await Service(verifier).SubmitAsync(new RawSubmission { Message = "hi", ChallengeToken = "pass" }, cancellationToken: Ct));
        Assert.NotNull(await _store.FindAsync(ok.Id.ToString("D"), Ct));
    }

    [Fact]
    public async Task No_token_is_refused_without_asking_and_a_throwing_verifier_is_a_refusal()
    {
        var verifier = new Verifier((_, _) => throw new HttpRequestException("Cloudflare down"));
        Assert.IsType<SubmitResult.Invalid>(await Service(verifier).SubmitAsync(new RawSubmission { Message = "hi" }, cancellationToken: Ct));
        Assert.Empty(verifier.Calls);
        Assert.IsType<SubmitResult.Invalid>(await Service(verifier).SubmitAsync(new RawSubmission { Message = "hi", ChallengeToken = "t" }, cancellationToken: Ct));
        Assert.Single(verifier.Calls);
    }

    [Fact]
    public async Task An_invalid_report_is_refused_for_its_own_faults_before_any_network_call()
    {
        var verifier = new Verifier((_, _) => true);
        var errors = Assert.IsType<SubmitResult.Invalid>(await Service(verifier).SubmitAsync(new RawSubmission { Message = "", ChallengeToken = "pass" }, cancellationToken: Ct)).Errors;
        Assert.True(errors.ContainsKey("message"));
        Assert.Empty(verifier.Calls);
    }

    private sealed class Siteverify(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
    {
        public List<(Uri? Uri, string Body)> Calls { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Calls.Add((request.RequestUri, request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken)));
            return answer(request);
        }
    }

    private static HttpResponseMessage Json(string json) => new(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    [Fact]
    public async Task Turnstile_asks_siteverify_with_the_secret_token_and_address()
    {
        var handler = new Siteverify(_ => Json("""{"success":true,"hostname":"shop.example"}"""));
        var verifier = new TurnstileChallengeVerifier(new HttpClient(handler), new TurnstileOptions { Secret = "0x4AAA-secret" });
        Assert.True(await verifier.VerifyAsync("tok", "203.0.113.7", Ct));
        var (uri, body) = Assert.Single(handler.Calls);
        Assert.Equal(new Uri("https://challenges.cloudflare.com/turnstile/v0/siteverify"), uri);
        var form = System.Web.HttpUtility.ParseQueryString(body);
        Assert.Equal(("0x4AAA-secret", "tok", "203.0.113.7"), (form["secret"], form["response"], form["remoteip"]));
    }

    [Fact]
    public async Task Turnstile_refuses_a_refusal_another_sites_token_and_any_failure_and_never_sends_an_empty_token()
    {
        TurnstileChallengeVerifier With(string json, params string[] hostnames) =>
            new(new HttpClient(new Siteverify(_ => Json(json))), new TurnstileOptions { Secret = "s", Hostnames = [.. hostnames] });
        Assert.False(await With("""{"success":false}""").VerifyAsync("t", null, Ct));
        Assert.False(await With("""{"success":true,"hostname":"evil.example"}""", "shop.example").VerifyAsync("t", null, Ct));
        Assert.True(await With("""{"success":true,"hostname":"shop.example"}""", "shop.example").VerifyAsync("t", null, Ct));
        var failing = new TurnstileChallengeVerifier(new HttpClient(new Siteverify(_ => throw new HttpRequestException("offline"))), new TurnstileOptions { Secret = "s" });
        Assert.False(await failing.VerifyAsync("t", null, Ct));
        var counting = new Siteverify(_ => Json("""{"success":true}"""));
        Assert.False(await new TurnstileChallengeVerifier(new HttpClient(counting), new TurnstileOptions { Secret = "s" }).VerifyAsync("", null, Ct));
        Assert.Empty(counting.Calls);
        Assert.Throws<ArgumentException>(() => new TurnstileChallengeVerifier(new HttpClient(counting), new TurnstileOptions { Secret = "" }));
    }
}
