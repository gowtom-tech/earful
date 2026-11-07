using System.Text.Json;
using FeedbackRelay.Testing;
using Microsoft.Extensions.Time.Testing;

namespace FeedbackRelay.Tests;

public class FeedbackServiceTests
{
    private readonly MemoryFeedbackStore _store = new();
    private readonly MemoryFileStore _files = new();
    private readonly RecordingNotifier _notifier = new();

    private FeedbackService Service(IFeedbackStore? store = null, IFileStore? files = null, IEnumerable<INotifier>? notifiers = null,
        IFeedbackDispatcher? dispatcher = null, bool noFiles = false) =>
        new(store ?? _store, notifiers ?? [_notifier], dispatcher ?? InlineDispatcher.Instance,
            new FeedbackServiceOptions { AppName = "Acme" }, noFiles ? null : files ?? _files,
            new FakeTimeProvider(new DateTimeOffset(2026, 11, 7, 10, 0, 0, TimeSpan.Zero)));

    [Fact]
    public async Task Stores_the_report_and_pings_without_the_email()
    {
        var result = await Service().SubmitAsync(
            new RawSubmission { Category = "bug", Message = "Checkout fails", ContactEmail = "me@example.com", Page = "/checkout?step=2" },
            new SubmissionContext { ReporterId = "user-1", ReporterLabel = "kevin" },
            TestContext.Current.CancellationToken);

        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;
        var report = _store.Reports[id];
        Assert.Equal(("bug", "Checkout fails", "me@example.com", "/checkout", "user-1", "new"),
            (report.Category, report.Message, report.ContactEmail, report.Page, report.ReporterId, report.Status));
        Assert.Equal(new DateTimeOffset(2026, 11, 7, 10, 0, 0, TimeSpan.Zero), report.CreatedAt);

        var ping = Assert.Single(_notifier.Notifications);
        Assert.Equal(("Acme feedback: bug", true, "kevin", id.ToString("N")[..8]), (ping.Title, ping.ReplyPossible, ping.ReporterLabel, ping.ShortRef));
        Assert.DoesNotContain("me@example.com", JsonSerializer.Serialize(ping), StringComparison.Ordinal);
        Assert.DoesNotContain("me@example.com", NotificationText.Render(ping), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Does_nothing_when_validation_fails()
    {
        var result = await Service().SubmitAsync(new RawSubmission { Message = "" }, cancellationToken: TestContext.Current.CancellationToken);
        Assert.IsType<SubmitResult.Invalid>(result);
        Assert.Empty(_store.Reports);
        Assert.Empty(_notifier.Notifications);
    }

    [Fact]
    public async Task Stores_files_under_the_report_id_and_sends_them_along()
    {
        var result = await Service().SubmitAsync(
            new RawSubmission { Message = "see pics", Files = [SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Webm)] },
            cancellationToken: TestContext.Current.CancellationToken);
        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;
        Assert.Equal([new StoredFile($"{id}/1.png", "image/png", 64), new StoredFile($"{id}/2.webm", "video/webm", 64)], _store.Reports[id].Files);
        var ping = Assert.Single(_notifier.Notifications);
        Assert.Equal(["1.png", "2.webm"], ping.Files.Select(f => f.Name));
        Assert.Equal("1 picture, 1 video", ping.FilesNote);
    }

    [Fact]
    public async Task Keeps_the_report_when_the_file_store_fails()
    {
        var result = await Service(files: new FailingFileStore()).SubmitAsync(
            new RawSubmission { Message = "x", Files = [SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Gif)] },
            cancellationToken: TestContext.Current.CancellationToken);
        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;
        Assert.Empty(_store.Reports[id].Files);
        var ping = Assert.Single(_notifier.Notifications);
        Assert.Equal(2, ping.Files.Count);
        Assert.Equal("2 could not be stored; shown here only", ping.FilesNote);
    }

    [Fact]
    public async Task Treats_a_missing_file_store_like_a_failing_one()
    {
        await Service(noFiles: true).SubmitAsync(new RawSubmission { Message = "x", Files = [SampleFiles.Create(FileKind.Png)] },
            cancellationToken: TestContext.Current.CancellationToken);
        Assert.Equal("1 could not be stored; shown here only", Assert.Single(_notifier.Notifications).FilesNote);
    }

    [Fact]
    public async Task Notifies_nobody_when_the_report_cannot_be_stored()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            Service(store: new BrokenStore()).SubmitAsync(new RawSubmission { Message = "x" }, cancellationToken: TestContext.Current.CancellationToken));
        Assert.Empty(_notifier.Notifications);
    }

    [Fact]
    public async Task Stores_before_it_notifies()
    {
        var order = new List<string>();
        var service = Service(store: new SpyStore(order), notifiers: [new SpyNotifier(order)]);
        await service.SubmitAsync(new RawSubmission { Message = "x" }, cancellationToken: TestContext.Current.CancellationToken);
        Assert.Equal(["store", "notify"], order);
    }

    [Fact]
    public async Task Isolates_notifiers()
    {
        var result = await Service(notifiers: [new FailingNotifier(), _notifier]).SubmitAsync(new RawSubmission { Message = "x" },
            cancellationToken: TestContext.Current.CancellationToken);
        Assert.IsType<SubmitResult.Accepted>(result);
        Assert.Single(_notifier.Notifications);
    }

    [Fact]
    public async Task Answers_before_queued_delivery_happens()
    {
        var queue = new NotificationQueue();
        await Service(dispatcher: queue).SubmitAsync(new RawSubmission { Message = "x" }, cancellationToken: TestContext.Current.CancellationToken);
        Assert.Empty(_notifier.Notifications);
        await queue.DrainAsync(TestContext.Current.CancellationToken);
        Assert.Single(_notifier.Notifications);
    }

    [Fact]
    public async Task Caps_the_user_agent()
    {
        var result = await Service().SubmitAsync(new RawSubmission { Message = "x" }, new SubmissionContext { UserAgent = new string('u', 400) },
            TestContext.Current.CancellationToken);
        Assert.Equal(300, _store.Reports[Assert.IsType<SubmitResult.Accepted>(result).Id].UserAgent!.Length);
    }

    private sealed class BrokenStore : IFeedbackStore
    {
        public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default) => throw new InvalidOperationException("db down");
    }

    private sealed class SpyStore(List<string> order) : IFeedbackStore
    {
        public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default)
        {
            order.Add("store");
            return Task.CompletedTask;
        }
    }

    private sealed class SpyNotifier(List<string> order) : INotifier
    {
        public string Name => "spy";

        public Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default)
        {
            order.Add("notify");
            return Task.CompletedTask;
        }
    }
}

public class NotificationQueueTests
{
    private static FeedbackNotification Notification(string message, int fileBytes = 0) => new()
    {
        ReportId = Guid.NewGuid(),
        Title = "Feedback: bug",
        Category = "bug",
        Message = message,
        CreatedAt = DateTimeOffset.UtcNow,
        Files = fileBytes > 0 ? [new NotificationFile("1.png", "image/png", new byte[fileBytes], true)] : [],
        FilesNote = fileBytes > 0 ? "1 picture" : null,
    };

    [Fact]
    public async Task Delivers_in_order_off_the_caller()
    {
        var queue = new NotificationQueue();
        var seen = new List<string>();
        Task Deliver(FeedbackNotification n, CancellationToken _)
        {
            seen.Add(n.Message);
            return Task.CompletedTask;
        }

        await queue.DispatchAsync(Notification("a"), Deliver, TestContext.Current.CancellationToken);
        await queue.DispatchAsync(Notification("b"), Deliver, TestContext.Current.CancellationToken);
        Assert.Empty(seen);
        await queue.DrainAsync(TestContext.Current.CancellationToken);
        Assert.Equal(["a", "b"], seen);
    }

    [Fact]
    public async Task Drops_new_notifications_when_full()
    {
        var queue = new NotificationQueue(new NotificationQueueOptions { Capacity = 1 });
        var seen = new List<string>();
        Task Deliver(FeedbackNotification n, CancellationToken _)
        {
            seen.Add(n.Message);
            return Task.CompletedTask;
        }

        await queue.DispatchAsync(Notification("a"), Deliver, TestContext.Current.CancellationToken);
        await queue.DispatchAsync(Notification("b"), Deliver, TestContext.Current.CancellationToken);
        await queue.DrainAsync(TestContext.Current.CancellationToken);
        Assert.Equal(["a"], seen);
    }

    [Fact]
    public async Task Sends_text_alone_over_the_memory_budget_and_releases_it()
    {
        var queue = new NotificationQueue(new NotificationQueueOptions { FileBudgetBytes = 100 });
        var seen = new List<FeedbackNotification>();
        Task Deliver(FeedbackNotification n, CancellationToken _)
        {
            seen.Add(n);
            return Task.CompletedTask;
        }

        await queue.DispatchAsync(Notification("a", 80), Deliver, TestContext.Current.CancellationToken);
        await queue.DispatchAsync(Notification("b", 80), Deliver, TestContext.Current.CancellationToken);
        Assert.Equal(80, queue.QueuedFileBytes);
        await queue.DrainAsync(TestContext.Current.CancellationToken);
        Assert.Equal(0, queue.QueuedFileBytes);
        Assert.Equal([1, 0], seen.Select(n => n.Files.Count));
        Assert.Equal("1 picture", seen[1].FilesNote);
        await queue.DispatchAsync(Notification("c", 80), Deliver, TestContext.Current.CancellationToken);
        await queue.DrainAsync(TestContext.Current.CancellationToken);
        Assert.Single(seen[2].Files);
    }

    [Fact]
    public async Task Keeps_going_after_a_failed_delivery()
    {
        var queue = new NotificationQueue();
        var seen = new List<string>();
        await queue.DispatchAsync(Notification("a"), (_, _) => throw new InvalidOperationException("boom"), TestContext.Current.CancellationToken);
        await queue.DispatchAsync(Notification("b"), (n, _) =>
        {
            seen.Add(n.Message);
            return Task.CompletedTask;
        }, TestContext.Current.CancellationToken);
        await queue.DrainAsync(TestContext.Current.CancellationToken);
        Assert.Equal(["b"], seen);
    }
}

public class TokenBucketRateLimiterTests
{
    [Fact]
    public async Task Allows_a_burst_then_refills()
    {
        var time = new FakeTimeProvider();
        var limiter = new TokenBucketRateLimiter(capacity: 2, refillPerSecond: 0.5, timeProvider: time);
        var ct = TestContext.Current.CancellationToken;
        Assert.True((await limiter.TakeAsync("a", ct)).Allowed);
        Assert.True((await limiter.TakeAsync("a", ct)).Allowed);
        Assert.Equal(new RateLimitDecision(false, 2), await limiter.TakeAsync("a", ct));
        Assert.True((await limiter.TakeAsync("b", ct)).Allowed);
        time.Advance(TimeSpan.FromSeconds(2));
        Assert.True((await limiter.TakeAsync("a", ct)).Allowed);
    }

    [Fact]
    public async Task Forgets_least_recently_used_keys()
    {
        var limiter = new TokenBucketRateLimiter(capacity: 1, refillPerSecond: 0, maxKeys: 2);
        var ct = TestContext.Current.CancellationToken;
        await limiter.TakeAsync("a", ct);
        await limiter.TakeAsync("b", ct);
        await limiter.TakeAsync("c", ct);
        Assert.True((await limiter.TakeAsync("a", ct)).Allowed);
        Assert.False((await limiter.TakeAsync("c", ct)).Allowed);
    }
}

public class NotificationTextTests
{
    private static readonly FeedbackNotification Base = new()
    {
        ReportId = Guid.Parse("3f2b8c1d-0000-4000-8000-000000000001"),
        Title = "Acme feedback: bug",
        Category = "bug",
        Message = "It broke",
        Page = "/checkout",
        ReplyPossible = true,
        CreatedAt = DateTimeOffset.UnixEpoch,
    };

    [Fact]
    public void Renders_the_same_text_as_the_typescript_implementation() =>
        Assert.Equal("Acme feedback: bug\n\nIt broke\n\nPage: /checkout\nReply possible: yes, email stored\nRef: 3f2b8c1d", NotificationText.Render(Base));

    [Fact]
    public void Adds_reporter_and_files_note()
    {
        var fields = NotificationText.Fields(Base with { Page = null, ReplyPossible = false, ReporterLabel = "ada", FilesNote = "1 picture" });
        Assert.Equal([("Page", "-"), ("Reporter", "ada"), ("Reply possible", "no email given"), ("Ref", "3f2b8c1d"), ("Attachments", "1 picture")], fields);
    }

    [Theory]
    [InlineData("3f2b8c1d", "3f2b8c1d")]
    [InlineData("3F2B8C1D00", "3f2b8c1d-00")]
    [InlineData("3f2b8c1d-0000-4000-8000-000000000001", "3f2b8c1d-0000-4000-8000-000000000001")]
    [InlineData("xyz", null)]
    [InlineData("", null)]
    public void Turns_short_refs_into_id_prefixes(string input, string? expected) => Assert.Equal(expected, ReportRef.ToIdPrefix(input));
}
