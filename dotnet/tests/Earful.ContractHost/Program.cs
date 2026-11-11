// The .NET contract host (docs/contract.md, "The contract host"): the endpoint mounted four ways over
// in-memory adapters, plus the inspection routes the suite reads, and the triage API. Test-only.
using System.Text.Json;
using Earful;
using Earful.AspNetCore;
using Earful.Testing;

var builder = WebApplication.CreateBuilder(args);
builder.Logging.SetMinimumLevel(LogLevel.Warning);

var store = new MemoryFeedbackStore();
var files = new MemoryFileStore();
var recorder = new RecordingNotifier();
var limited = new TokenBucketRateLimiter(capacity: 2, refillPerSecond: 0);
var generous = new TokenBucketRateLimiter(capacity: 10_000, refillPerSecond: 1000);

builder.Services.AddSingleton<ITriageStore>(store);
builder.Services.AddSingleton<IFileStore>(files); // optional, resolved for file serving

var app = builder.Build();

FeedbackService Service(IFileStore fileStore, INotifier notifier) =>
    new(store, [notifier], InlineDispatcher.Instance, new FeedbackServiceOptions(), fileStore);

void Mount(string path, FeedbackService service, IFeedbackRateLimiter limiter) =>
    app.MapEarful(path, o =>
    {
        o.EndpointName = path.Trim('/');
        o.Service = service;
        o.RateLimiter = limiter;
    });

Mount("/feedback", Service(files, recorder), generous);
Mount("/feedback-limited", Service(files, recorder), limited);
Mount("/feedback-failing-files", Service(new FailingFileStore(), recorder), generous);
Mount("/feedback-failing-notifier", Service(files, new FailingNotifier()), generous);
#pragma warning disable EARFUL001 // because: the contract host exercises the experimental scanner hook
Mount("/feedback-infected", new FeedbackService(store, [recorder], InlineDispatcher.Instance, new FeedbackServiceOptions(), files, null, null, [],
    new FixedScanner(new ScanVerdict(ScanStatus.Infected, "Contract-Test"))), generous);
#pragma warning restore EARFUL001

// A human check that accepts only the token "pass" (contract.md, "The contract host").
Mount("/feedback-challenged", new FeedbackService(store, [recorder], InlineDispatcher.Instance,
    new FeedbackServiceOptions { Challenge = new PassOnlyChallenge() }, files), generous);

app.MapEarfulTriage("/triage", o => o.Tokens.Add("contract-token"));

app.MapPost("/__contract/reset", () =>
{
    store.Reports.Clear();
    files.Files.Clear();
    recorder.Notifications.Clear();
    limited.Reset();
    return Results.NoContent();
});

var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
app.MapGet("/__contract/reports/{id:guid}", (Guid id) =>
{
    if (!store.Reports.TryGetValue(id, out var report))
        return Results.NotFound();
    var notifications = recorder.Notifications
        .Where(n => n.ReportId == id)
        .Select(n => new
        {
            title = n.Title,
            text = NotificationText.Render(n),
            replyPossible = n.ReplyPossible,
            files = n.Files.Select(f => new { name = f.Name, contentType = f.ContentType, size = f.Bytes.Length }),
            filesNote = n.FilesNote,
        });
    return Results.Json(new { report, notifications }, json);
});

app.Run();

internal sealed class PassOnlyChallenge : IFeedbackChallengeVerifier
{
    public Task<bool> VerifyAsync(string token, string? remoteIp, CancellationToken cancellationToken = default) =>
        Task.FromResult(string.Equals(token, "pass", StringComparison.Ordinal));
}
