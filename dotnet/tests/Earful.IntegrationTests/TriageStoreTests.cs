using Earful.MongoDB;
using Earful.PostgreSql;
using MongoDB.Bson;
using MongoDB.Driver;
using Npgsql;

namespace Earful.IntegrationTests;

/// <summary>The same behaviour, checked against every triage store.</summary>
public abstract class TriageStoreTests
{
    protected abstract Task<ITriageStore> CreateStoreAsync();

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task Saves_and_finds_a_report_by_full_id_and_short_ref()
    {
        var store = await CreateStoreAsync();
        var report = Services.Report();
        await store.SaveAsync(report, Ct);
        var found = await store.FindAsync(report.Id.ToString(), Ct);
        Assert.NotNull(found);
        Assert.Equal(report, found with { Files = report.Files });
        Assert.Equal(report.Files, found.Files);
        Assert.Equal(report.Id, (await store.FindAsync(report.Id.ToString("N")[..8], Ct))?.Id);
        Assert.Null(await store.FindAsync("ffffffff", Ct));
        Assert.Null(await store.FindAsync("not hex", Ct));
    }

    [Fact]
    public async Task Refuses_a_duplicate_id()
    {
        var store = await CreateStoreAsync();
        var report = Services.Report();
        await store.SaveAsync(report, Ct);
        await Assert.ThrowsAnyAsync<Exception>(() => store.SaveAsync(report, Ct));
    }

    [Fact]
    public async Task Lists_newest_first_filtered_by_status()
    {
        var store = await CreateStoreAsync();
        var now = DateTimeOffset.UtcNow;
        var older = Services.Report(at: now.AddMinutes(-2));
        var newer = Services.Report(at: now.AddMinutes(-1));
        var done = Services.Report(status: FeedbackStatus.Addressed, at: now);
        foreach (var r in new[] { older, newer, done })
            await store.SaveAsync(r, Ct);
        Assert.Equal([done.Id, newer.Id, older.Id], (await store.ListAsync(cancellationToken: Ct)).Select(r => r.Id));
        Assert.Equal([newer.Id, older.Id], (await store.ListAsync(FeedbackStatus.New, cancellationToken: Ct)).Select(r => r.Id));
        Assert.Single(await store.ListAsync(limit: 1, cancellationToken: Ct));
    }

    [Fact]
    public async Task Sets_and_clears_the_triage_state()
    {
        var store = await CreateStoreAsync();
        var report = Services.Report();
        await store.SaveAsync(report, Ct);
        Assert.True(await store.SetStatusAsync(report.Id, FeedbackStatus.Addressed, "shipped in 1.2.0", Ct));
        var found = await store.FindAsync(report.Id.ToString(), Ct);
        Assert.Equal((FeedbackStatus.Addressed, "shipped in 1.2.0"), (found!.Status, found.Resolution));
        Assert.NotNull(found.ResolvedAt);
        Assert.True(await store.SetStatusAsync(report.Id, FeedbackStatus.New, null, Ct));
        Assert.Null((await store.FindAsync(report.Id.ToString(), Ct))!.ResolvedAt);
        Assert.False(await store.SetStatusAsync(Guid.NewGuid(), FeedbackStatus.Dismissed, null, Ct));
    }

    [Fact]
    public async Task Keeps_in_progress_open_and_treats_declined_as_resolved()
    {
        var store = await CreateStoreAsync();
        var report = Services.Report();
        await store.SaveAsync(report, Ct);
        Assert.True(await store.SetStatusAsync(report.Id, FeedbackStatus.InProgress, "draft PR opened", Ct));
        var working = await store.FindAsync(report.Id.ToString(), Ct);
        Assert.Equal(("in_progress", "draft PR opened", (DateTimeOffset?)null), (working!.Status, working.Resolution, working.ResolvedAt));
        Assert.Contains(await store.ListAsync(FeedbackStatus.InProgress, 200, Ct), r => r.Id == report.Id);
        Assert.True(await store.SetStatusAsync(report.Id, FeedbackStatus.Declined, "not worth doing", Ct));
        var declined = await store.FindAsync(report.Id.ToString(), Ct);
        Assert.Equal(("declined", "not worth doing"), (declined!.Status, declined.Resolution));
        Assert.NotNull(declined.ResolvedAt);
        Assert.Contains(await store.ListAsync(FeedbackStatus.Declined, 200, Ct), r => r.Id == report.Id);
    }

    [Fact]
    public async Task Anonymizes_a_reporter_but_keeps_the_reports_and_triage()
    {
        var store = await CreateStoreAsync();
        var mine = Services.Report(reporterId: "user-1");
        var theirs = Services.Report(reporterId: "user-2");
        await store.SaveAsync(mine, Ct);
        await store.SaveAsync(theirs, Ct);
        await store.SetStatusAsync(mine.Id, FeedbackStatus.Addressed, "fixed", Ct);

        var result = await store.AnonymizeReporterAsync("user-1", Ct);
        Assert.Equal(1, result.Reports);
        Assert.Equal([$"{mine.Id}/1.png"], result.FileKeys);
        var kept = (await store.FindAsync(mine.Id.ToString(), Ct))!;
        Assert.Equal((null, null, null, 0), (kept.ReporterId, kept.ContactEmail, kept.UserAgent, kept.Files.Count));
        Assert.Equal(("It broke", FeedbackStatus.Addressed, "fixed"), (kept.Message, kept.Status, kept.Resolution));
        Assert.Equal("user-2", (await store.FindAsync(theirs.Id.ToString(), Ct))!.ReporterId);
    }
}

public sealed class PostgresFeedbackStoreTests : TriageStoreTests, IAsyncLifetime
{
    private readonly NpgsqlDataSource _dataSource = NpgsqlDataSource.Create(Services.Postgres);
    private readonly string _table = Services.Unique("feedback_test_");

    protected override async Task<ITriageStore> CreateStoreAsync()
    {
        var store = new PostgresFeedbackStore(_dataSource, new PostgresFeedbackStoreOptions { TableName = _table });
        await store.EnsureSchemaAsync(TestContext.Current.CancellationToken);
        await store.EnsureSchemaAsync(TestContext.Current.CancellationToken); // idempotent
        return store;
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync()
    {
        await using (var drop = _dataSource.CreateCommand($"DROP TABLE IF EXISTS {_table}_outbox, {_table}"))
            await drop.ExecuteNonQueryAsync();
        await _dataSource.DisposeAsync();
    }
}

public sealed class MongoFeedbackStoreTests : TriageStoreTests, IAsyncLifetime
{
    private readonly IMongoDatabase _database = new MongoClient(Services.Mongo).GetDatabase(Services.Unique("feedback_test_"));

    protected override async Task<ITriageStore> CreateStoreAsync()
    {
        var store = new MongoFeedbackStore(_database);
        await store.EnsureIndexesAsync(TestContext.Current.CancellationToken);
        return store;
    }

    [Fact]
    public async Task Stores_the_id_as_a_string_for_other_languages()
    {
        var store = await CreateStoreAsync();
        var report = Services.Report();
        await store.SaveAsync(report, TestContext.Current.CancellationToken);
        var raw = await _database.GetCollection<BsonDocument>("feedback_reports")
            .Find(BsonDocument.Parse("{}")).FirstAsync(TestContext.Current.CancellationToken);
        Assert.Equal(report.Id.ToString(), raw["_id"].AsString);
        Assert.Equal("me@example.com", raw["contactEmail"].AsString);
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync() => await _database.Client.DropDatabaseAsync(_database.DatabaseNamespace.DatabaseName);
}
