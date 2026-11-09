using System.Text.Json;

namespace Earful.Tests;


/// <summary>
/// The same outbox behaviour, checked against every store (memory here, MongoDB and PostgreSQL in
/// Earful.IntegrationTests, which links this file). Mirrors packages/test-support/src/outbox.ts.
/// </summary>
public abstract class OutboxStoreTests
{
    protected abstract Task<IOutboxStore> CreateStoreAsync();

    private static readonly DateTimeOffset T0 = new(2026, 11, 8, 10, 0, 0, TimeSpan.Zero);
    private static readonly TimeSpan Minute = TimeSpan.FromMinutes(1);

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static DateTimeOffset At(double ms) => T0.AddMilliseconds(ms);

    protected static FeedbackReport NewReport(string? reporterId = null) => new()
    {
        Id = Guid.NewGuid(),
        Category = "bug",
        Message = "It broke",
        ContactEmail = "me@example.com",
        Page = "/checkout",
        ReporterId = reporterId,
        Files = [],
        CreatedAt = DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()),
    };

    protected static OutboxEntry Entry(FeedbackReport r, string publisher, DateTimeOffset? createdAt = null, int? statusSequence = null, string? payload = null)
    {
        var type = statusSequence is null ? ReportEventTypes.Created : ReportEventTypes.StatusChanged;
        var id = ReportEvents.EventId(r.Id, type, statusSequence ?? 1);
        return new OutboxEntry(id, publisher, type, r.Id, payload ?? $"{{\"id\":\"{id}\"}}", createdAt ?? T0);
    }

    [Fact]
    public async Task Saves_the_report_and_one_delivery_per_publisher()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "a"), Entry(r, "b")], Ct);
        Assert.Equal(r.Id, (await store.FindAsync(r.Id.ToString(), Ct))?.Id);
        var a = await store.ClaimPendingAsync("a", 10, At(0), Minute, Ct);
        var claimed = Assert.Single(a);
        Assert.Equal((Entry(r, "a"), 1), (claimed.Entry, claimed.Attempts));
        Assert.False(string.IsNullOrEmpty(claimed.Lease));
        Assert.Single(await store.ClaimPendingAsync("b", 10, At(0), Minute, Ct));
        Assert.Empty(await store.ClaimPendingAsync("c", 10, At(0), Minute, Ct));
    }

    [Fact]
    public async Task Writes_neither_when_the_report_is_refused()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [], Ct);
        await Assert.ThrowsAnyAsync<Exception>(() => store.SaveWithEventsAsync(r with { Message = "again" }, [Entry(r, "dup")], Ct));
        Assert.Empty(await store.ClaimPendingAsync("dup", 10, At(0), Minute, Ct));
        Assert.Equal("It broke", (await store.FindAsync(r.Id.ToString(), Ct))?.Message);
    }

    [Fact]
    public async Task Does_not_hand_out_a_leased_delivery_until_the_lease_runs_out()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "lease")], Ct);
        Assert.Single(await store.ClaimPendingAsync("lease", 10, At(0), Minute, Ct));
        Assert.Empty(await store.ClaimPendingAsync("lease", 10, At(59_000), Minute, Ct));
        Assert.Equal([2], (await store.ClaimPendingAsync("lease", 10, At(60_000), Minute, Ct)).Select(d => d.Attempts));
    }

    [Fact]
    public async Task Records_an_outcome_only_under_the_lease_that_claimed_the_delivery()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "owner")], Ct);
        var old = Assert.Single(await store.ClaimPendingAsync("owner", 10, At(0), TimeSpan.FromSeconds(1), Ct));

        // The first lease runs out and another relay claims the delivery.
        var mine = Assert.Single(await store.ClaimPendingAsync("owner", 10, At(2_000), Minute, Ct));
        Assert.NotEqual(old.Lease, mine.Lease);
        var id = old.Entry.EventId;
        Assert.False(await store.MarkDeliveredAsync(id, "owner", old.Lease, At(2_001), Ct));
        Assert.False(await store.MarkFailedAsync(id, "owner", old.Lease, "late", At(2_001), Ct));
        Assert.False(await store.MarkDeadAsync(id, "owner", old.Lease, "late", At(2_001), Ct));
        Assert.False(await store.ReleaseAsync(id, "owner", old.Lease, Ct));

        // Still leased to the second claim, which records the outcome.
        Assert.Empty(await store.ClaimPendingAsync("owner", 10, At(3_000), Minute, Ct));
        Assert.True(await store.MarkDeliveredAsync(id, "owner", mine.Lease, At(3_000), Ct));
        Assert.Equal(new OutboxStats(0, 0, null), await store.GetOutboxStatsAsync("owner", Ct));
    }

    [Fact]
    public async Task Hands_a_leased_delivery_back_unsent_due_at_once_without_counting_the_attempt()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "back")], Ct);
        var first = Assert.Single(await store.ClaimPendingAsync("back", 10, At(0), Minute, Ct));
        Assert.True(await store.MarkFailedAsync(first.Entry.EventId, "back", first.Lease, "HTTP 500", At(10_000), Ct));
        var second = Assert.Single(await store.ClaimPendingAsync("back", 10, At(10_000), Minute, Ct));
        Assert.Equal(2, second.Attempts);
        Assert.True(await store.ReleaseAsync(second.Entry.EventId, "back", second.Lease, Ct));
        Assert.False(await store.ReleaseAsync(second.Entry.EventId, "back", second.Lease, Ct));
        Assert.Equal(2, Assert.Single(await store.ClaimPendingAsync("back", 10, At(10_001), Minute, Ct)).Attempts);
    }

    [Fact]
    public async Task Hands_each_delivery_to_only_one_of_two_concurrent_claims()
    {
        var store = await CreateStoreAsync();
        for (var i = 0; i < 6; i++)
        {
            var r = NewReport();
            await store.SaveWithEventsAsync(r, [Entry(r, "race")], Ct);
        }

        var claims = await Task.WhenAll(
            store.ClaimPendingAsync("race", 6, At(0), Minute, Ct),
            store.ClaimPendingAsync("race", 6, At(0), Minute, Ct));
        var ids = claims.SelectMany(c => c).Select(d => d.Entry.EventId).ToList();
        Assert.Equal(6, ids.Count);
        Assert.Equal(6, ids.Distinct().Count());
    }

    [Fact]
    public async Task Respects_the_limit_oldest_first()
    {
        var store = await CreateStoreAsync();
        var older = NewReport();
        var newer = NewReport();
        await store.SaveWithEventsAsync(newer, [Entry(newer, "limit", At(5))], Ct);
        await store.SaveWithEventsAsync(older, [Entry(older, "limit", At(1))], Ct);
        Assert.Equal([older.Id], (await store.ClaimPendingAsync("limit", 1, At(10), Minute, Ct)).Select(d => d.Entry.ReportId));
    }

    [Fact]
    public async Task Does_not_hand_out_a_delivered_event_again()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "done")], Ct);
        var d = Assert.Single(await store.ClaimPendingAsync("done", 10, At(0), TimeSpan.FromSeconds(1), Ct));
        Assert.True(await store.MarkDeliveredAsync(d.Entry.EventId, "done", d.Lease, At(10), Ct));
        Assert.Empty(await store.ClaimPendingAsync("done", 10, At(5_000), TimeSpan.FromSeconds(1), Ct));
        Assert.Equal(new OutboxStats(0, 0, null), await store.GetOutboxStatsAsync("done", Ct));
    }

    [Fact]
    public async Task Purges_only_deliveries_delivered_before_the_cutoff()
    {
        var store = await CreateStoreAsync();
        var publisher = $"purge-{Guid.NewGuid():N}";
        var early = NewReport();
        var late = NewReport();
        var waiting = NewReport();
        var dead = NewReport();
        foreach (var r in new[] { early, late, waiting, dead })
            await store.SaveWithEventsAsync(r, [Entry(r, publisher)], Ct);
        var claimed = await store.ClaimPendingAsync(publisher, 10, At(0), Minute, Ct);
        string Lease(FeedbackReport r) => claimed.Single(d => d.Entry.ReportId == r.Id).Lease;
        await store.MarkDeliveredAsync(Entry(early, publisher).EventId, publisher, Lease(early), At(1_000), Ct);
        await store.MarkDeliveredAsync(Entry(late, publisher).EventId, publisher, Lease(late), At(3_000), Ct);
        await store.MarkDeadAsync(Entry(dead, publisher).EventId, publisher, Lease(dead), "gave up", At(1_000), Ct);
        await store.ReleaseAsync(Entry(waiting, publisher).EventId, publisher, Lease(waiting), Ct);

        Assert.Equal(1, await store.PurgeDeliveredAsync(At(3_000), Ct)); // delivered exactly at the cutoff stays
        Assert.Equal(0, await store.PurgeDeliveredAsync(At(3_000), Ct));
        Assert.Equal(new OutboxStats(1, 1, T0), await store.GetOutboxStatsAsync(publisher, Ct));
        Assert.Equal(1, await store.RedriveAsync(new RedriveFilter(publisher), At(5_000), Ct)); // the dead one is still there
        Assert.Equal(1, await store.PurgeDeliveredAsync(At(3_001), Ct));
        Assert.Equal(
            new[] { waiting.Id, dead.Id }.Order(),
            (await store.ClaimPendingAsync(publisher, 10, At(5_000), Minute, Ct)).Select(d => d.Entry.ReportId).Order());
        Assert.Equal(early.Id, (await store.FindAsync(early.Id.ToString(), Ct))?.Id); // purging events never removes reports
    }

    [Fact]
    public async Task Releases_a_failed_delivery_and_retries_it_when_due()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "retry")], Ct);
        var d = Assert.Single(await store.ClaimPendingAsync("retry", 10, At(0), Minute, Ct));
        Assert.True(await store.MarkFailedAsync(d.Entry.EventId, "retry", d.Lease, "HTTP 500", At(30_000), Ct));
        Assert.Empty(await store.ClaimPendingAsync("retry", 10, At(29_000), Minute, Ct));
        Assert.Equal([2], (await store.ClaimPendingAsync("retry", 10, At(30_000), Minute, Ct)).Select(x => x.Attempts));
    }

    [Fact]
    public async Task Keeps_dead_deliveries_until_re_driven_then_retries_them_afresh()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        var s = NewReport();
        await store.SaveWithEventsAsync(r, [Entry(r, "dead")], Ct);
        await store.SaveWithEventsAsync(s, [Entry(s, "dead")], Ct);
        foreach (var d in await store.ClaimPendingAsync("dead", 10, At(0), Minute, Ct))
            await store.MarkDeadAsync(d.Entry.EventId, "dead", d.Lease, "gave up", At(1), Ct);
        Assert.Empty(await store.ClaimPendingAsync("dead", 10, At(120_000), Minute, Ct));
        Assert.Equal(new OutboxStats(0, 2, null), await store.GetOutboxStatsAsync("dead", Ct));

        Assert.Equal(1, await store.RedriveAsync(new RedriveFilter("dead", Entry(r, "dead").EventId), At(200_000), Ct));
        Assert.Equal((1L, 1L), ((await store.GetOutboxStatsAsync("dead", Ct)).Pending, (await store.GetOutboxStatsAsync("dead", Ct)).Dead));
        Assert.Equal(0, await store.RedriveAsync(new RedriveFilter("elsewhere"), At(200_000), Ct));
        Assert.Equal(1, await store.RedriveAsync(new RedriveFilter("dead"), At(200_000), Ct));
        Assert.Equal([1, 1], (await store.ClaimPendingAsync("dead", 10, At(200_000), Minute, Ct)).Select(d => d.Attempts));
    }

    [Fact]
    public async Task Counts_pending_deliveries_and_the_oldest_per_publisher()
    {
        var store = await CreateStoreAsync();
        var a = NewReport();
        var b = NewReport();
        await store.SaveWithEventsAsync(a, [Entry(a, "stats", At(1_000)), Entry(a, "other")], Ct);
        await store.SaveWithEventsAsync(b, [Entry(b, "stats", At(2_000))], Ct);
        await store.ClaimPendingAsync("stats", 1, At(5_000), Minute, Ct); // leased is still pending
        Assert.Equal(new OutboxStats(2, 0, At(1_000)), await store.GetOutboxStatsAsync("stats", Ct));
    }

    [Fact]
    public async Task Sets_the_status_with_its_deliveries_numbering_changes_from_one()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [], Ct);
        var seen = new List<(int, string, string)>();
        Func<StatusChange, IReadOnlyList<OutboxEntry>> write = change =>
        {
            seen.Add((change.Sequence, change.PreviousStatus, change.Status));
            Assert.Equal(r.Id, change.ReportId);
            return [Entry(r, "status", statusSequence: change.Sequence)];
        };
        Assert.True(await store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.Addressed, "fixed", write, Ct));
        Assert.True(await store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.Addressed, "fixed", _ => [], Ct));
        Assert.True(await store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.New, null, write, Ct));
        Assert.Equal([(1, "new", "addressed"), (2, "addressed", "new")], seen);
        Assert.Equal(["1", "2"], (await store.ClaimPendingAsync("status", 10, At(0), Minute, Ct)).Select(d => d.Entry.EventId.Split(':')[^1]));
        var found = await store.FindAsync(r.Id.ToString(), Ct);
        Assert.Equal((FeedbackStatus.New, null, null), (found!.Status, found.Resolution, found.ResolvedAt));
        Assert.False(await store.SetStatusWithEventsAsync(Guid.NewGuid(), FeedbackStatus.Dismissed, null, write, Ct));
    }

    [Fact]
    public async Task Stores_the_change_time_as_the_resolution_time()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [], Ct);
        DateTimeOffset? changedAt = null;
        await store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.Dismissed, "spam", change =>
        {
            changedAt = change.ChangedAt;
            return [];
        }, Ct);
        Assert.NotNull(changedAt);
        Assert.Equal(changedAt!.Value.ToUnixTimeMilliseconds(), (await store.FindAsync(r.Id.ToString(), Ct))!.ResolvedAt!.Value.ToUnixTimeMilliseconds());
    }

    [Fact]
    public async Task Leaves_an_in_progress_report_unresolved()
    {
        var store = await CreateStoreAsync();
        var r = NewReport();
        await store.SaveWithEventsAsync(r, [], Ct);
        await store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.Declined, "not worth doing", _ => [], Ct);
        Assert.NotNull((await store.FindAsync(r.Id.ToString(), Ct))!.ResolvedAt);
        await store.SetStatusWithEventsAsync(r.Id, FeedbackStatus.InProgress, null, _ => [], Ct);
        var found = await store.FindAsync(r.Id.ToString(), Ct);
        Assert.Equal(("in_progress", (DateTimeOffset?)null), (found!.Status, found.ResolvedAt));
    }

    [Fact]
    public void Knows_every_status_and_which_ones_are_open()
    {
        Assert.Equal(["new", "in_progress", "addressed", "declined", "dismissed"], FeedbackStatus.All);
        Assert.All(FeedbackStatus.All, s => Assert.True(FeedbackStatus.IsValid(s)));
        Assert.False(FeedbackStatus.IsValid("closed"));
        Assert.Equal(["new", "in_progress"], FeedbackStatus.All.Where(FeedbackStatus.IsOpen));
    }

    [Fact]
    public async Task Removes_what_identifies_the_reporter_from_their_waiting_events()
    {
        var store = await CreateStoreAsync();
        var reporterId = $"user-{Guid.NewGuid()}";
        var mine = NewReport(reporterId) with { Files = [new StoredFile("k/1.png", "image/png", 1)] };
        var other = NewReport("someone-else");
        await store.SaveWithEventsAsync(mine, [Entry(mine, "anon", payload: ReportEvents.Created(mine, "https://shop.example", includeContactEmail: true))], Ct);
        await store.SaveWithEventsAsync(other, [Entry(other, "anon", payload: ReportEvents.Created(other, "https://shop.example", includeContactEmail: true))], Ct);
        await store.AnonymizeReporterAsync(reporterId, Ct);
        var claimed = await store.ClaimPendingAsync("anon", 10, At(0), Minute, Ct);
        var data = claimed.ToDictionary(d => d.Entry.ReportId, d => JsonDocument.Parse(d.Entry.Payload).RootElement.GetProperty("data"));
        Assert.Equal(JsonValueKind.Null, data[mine.Id].GetProperty("reporterId").ValueKind);
        Assert.Equal(JsonValueKind.Null, data[mine.Id].GetProperty("contactEmail").ValueKind);
        Assert.Equal(0, data[mine.Id].GetProperty("files").GetArrayLength());
        Assert.Equal("someone-else", data[other.Id].GetProperty("reporterId").GetString());
        Assert.Equal("me@example.com", data[other.Id].GetProperty("contactEmail").GetString());
    }
}

public sealed class MemoryOutboxStoreTests : OutboxStoreTests
{
    protected override Task<IOutboxStore> CreateStoreAsync() => Task.FromResult<IOutboxStore>(new Earful.Testing.MemoryFeedbackStore());
}
