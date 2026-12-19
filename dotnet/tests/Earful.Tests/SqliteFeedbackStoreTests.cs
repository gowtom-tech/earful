using System.Globalization;
using System.Text.Json;
using Earful.Sqlite;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;

namespace Earful.Tests;

internal sealed class SqliteTestDb : IAsyncDisposable
{
    private static readonly string[] Suffixes = ["", "-wal", "-shm"];

    public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"earful-test-{Guid.NewGuid():N}.db");

    public string ConnectionString => $"Data Source={Path}";

    public async Task<object?> ScalarAsync(string sql, CancellationToken cancellationToken)
    {
        await using var connection = new SqliteConnection(ConnectionString);
        await connection.OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        return await command.ExecuteScalarAsync(cancellationToken);
    }

    public async Task ExecuteAsync(string sql, CancellationToken cancellationToken)
    {
        await using var connection = new SqliteConnection(ConnectionString);
        await connection.OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public async Task<List<string>> ReadColumnsAsync(string table, CancellationToken cancellationToken)
    {
        var columns = new List<string>();
        await using var connection = new SqliteConnection(ConnectionString);
        await connection.OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText = $"PRAGMA table_info({table})";
        await using var reader = await command.ExecuteReaderAsync(cancellationToken);
        while (await reader.ReadAsync(cancellationToken))
            columns.Add($"{reader.GetString(1)}:{reader.GetString(2)}");
        return columns;
    }

    public ValueTask DisposeAsync()
    {
        using (var connection = new SqliteConnection(ConnectionString))
            SqliteConnection.ClearPool(connection);

        foreach (var suffix in Suffixes)
        {
            var file = Path + suffix;
            if (File.Exists(file))
                File.Delete(file);
        }

        return ValueTask.CompletedTask;
    }
}

public sealed class SqliteFeedbackStoreTests : IAsyncLifetime
{
    private readonly SqliteTestDb _db = new();

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static FeedbackReport NewReport(string? reporterId = null, string status = FeedbackStatus.New, DateTimeOffset? at = null)
    {
        var id = Guid.NewGuid();
        return new FeedbackReport
        {
            Id = id,
            Category = "bug",
            Message = "It broke",
            ContactEmail = "me@example.com",
            Page = "/checkout",
            ReporterId = reporterId,
            UserAgent = "Test/1.0",
            Files = [new StoredFile($"{id}/1.png", "image/png", 64)],
            Status = status,
            CreatedAt = DateTimeOffset.FromUnixTimeMilliseconds((at ?? DateTimeOffset.UtcNow).ToUnixTimeMilliseconds()),
        };
    }

    private static OutboxEntry Entry(FeedbackReport report, string publisher, string? payload = null, int? statusSequence = null)
    {
        var type = statusSequence is null ? ReportEventTypes.Created : ReportEventTypes.StatusChanged;
        return new OutboxEntry(
            ReportEvents.EventId(report.Id, type, statusSequence ?? 1),
            publisher,
            type,
            report.Id,
            payload ?? "{}",
            DateTimeOffset.UtcNow);
    }

    private async Task<SqliteFeedbackStore> CreateStoreAsync(SqliteFeedbackStoreOptions? options = null)
    {
        var store = new SqliteFeedbackStore(_db.ConnectionString, options);
        await store.EnsureSchemaAsync(Ct);
        return store;
    }

    [Fact]
    public async Task Saves_and_finds_a_report_by_full_id_and_short_ref()
    {
        var store = await CreateStoreAsync();
        var report = NewReport();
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
        var report = NewReport();
        await store.SaveAsync(report, Ct);
        await Assert.ThrowsAnyAsync<SqliteException>(() => store.SaveAsync(report, Ct));
    }

    [Fact]
    public async Task Lists_newest_first_filtered_by_status()
    {
        var store = await CreateStoreAsync();
        var now = DateTimeOffset.UtcNow;
        var older = NewReport(at: now.AddMinutes(-2));
        var newer = NewReport(at: now.AddMinutes(-1));
        var done = NewReport(status: FeedbackStatus.Addressed, at: now);
        foreach (var r in new[] { older, newer, done })
            await store.SaveAsync(r, Ct);

        Assert.Equal([done.Id, newer.Id, older.Id], (await store.ListAsync(cancellationToken: Ct)).Select(r => r.Id));
        Assert.Equal([newer.Id, older.Id], (await store.ListAsync(FeedbackStatus.New, cancellationToken: Ct)).Select(r => r.Id));
        Assert.Single(await store.ListAsync(limit: 1, cancellationToken: Ct));
        Assert.Empty(await store.ListAsync(limit: 0, cancellationToken: Ct));
    }

    [Fact]
    public async Task Sets_and_clears_the_triage_state()
    {
        var store = await CreateStoreAsync();
        var report = NewReport();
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
        var report = NewReport();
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
        var mine = NewReport(reporterId: "user-1");
        var theirs = NewReport(reporterId: "user-2");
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
        Assert.Equal(new AnonymizeResult(0, []), await store.AnonymizeReporterAsync("nobody", Ct));
    }

    [Fact]
    public async Task Creates_its_schema_idempotently_and_enables_wal_mode()
    {
        var store = await CreateStoreAsync();
        await store.EnsureSchemaAsync(Ct);

        var mode = Convert.ToString(await _db.ScalarAsync("PRAGMA journal_mode;", Ct), CultureInfo.InvariantCulture);
        Assert.Equal("wal", mode?.ToLowerInvariant());
        Assert.Contains("CREATE TABLE IF NOT EXISTS feedback_reports", store.SchemaSql, StringComparison.Ordinal);
        Assert.Contains("CREATE TABLE IF NOT EXISTS feedback_outbox", store.SchemaSql, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Keeps_SetStatus_and_AnonymizeReporter_working_on_a_table_without_outbox()
    {
        const string table = "legacy_reports";
        await _db.ExecuteAsync($"""
            CREATE TABLE {table} (
              id TEXT PRIMARY KEY,
              category TEXT NOT NULL,
              message TEXT NOT NULL,
              contact_email TEXT,
              page TEXT,
              reporter_id TEXT,
              user_agent TEXT,
              files TEXT NOT NULL DEFAULT '[]',
              status TEXT NOT NULL DEFAULT 'new',
              created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
              resolved_at TEXT,
              resolution TEXT
            );
            """, Ct);

        var store = new SqliteFeedbackStore(_db.ConnectionString, new SqliteFeedbackStoreOptions { TableName = table });
        var report = NewReport(reporterId: "leaving");
        await store.SaveAsync(report, Ct);

        Assert.True(await store.SetStatusAsync(report.Id, FeedbackStatus.Addressed, "fixed", Ct));
        var found = await store.FindAsync(report.Id.ToString(), Ct);
        Assert.Equal((FeedbackStatus.Addressed, "fixed"), (found!.Status, found.Resolution));

        Assert.Equal(1, (await store.AnonymizeReporterAsync("leaving", Ct)).Reports);
        Assert.Null((await store.FindAsync(report.Id.ToString(), Ct))!.ReporterId);
    }

    [Fact]
    public async Task Rolls_the_report_back_when_its_outbox_rows_cannot_be_written()
    {
        var store = await CreateStoreAsync();
        var report = NewReport();

        await Assert.ThrowsAnyAsync<SqliteException>(() =>
            store.SaveWithEventsAsync(report, [Entry(report, "hook"), Entry(report, "hook")], Ct));
        Assert.Null(await store.FindAsync(report.Id.ToString(), Ct));
        Assert.Empty(await store.ClaimPendingAsync("hook", 10, DateTimeOffset.UtcNow, TimeSpan.FromMinutes(1), Ct));
    }

    [Fact]
    public async Task Leaves_the_status_unchanged_when_its_outbox_rows_cannot_be_written()
    {
        var store = await CreateStoreAsync();
        var report = NewReport();
        await store.SaveAsync(report, Ct);

        await Assert.ThrowsAnyAsync<SqliteException>(() =>
            store.SetStatusWithEventsAsync(
                report.Id,
                FeedbackStatus.Addressed,
                "x",
                c => [Entry(report, "hook", statusSequence: c.Sequence), Entry(report, "hook", statusSequence: c.Sequence)],
                Ct));

        var found = await store.FindAsync(report.Id.ToString(), Ct);
        Assert.Equal((FeedbackStatus.New, null), (found!.Status, found.Resolution));
    }

    [Fact]
    public async Task Still_removes_the_reporter_from_their_waiting_events_when_anonymizing_is_retried_after_a_failure()
    {
        var store = await CreateStoreAsync();
        var reporterId = $"user-{Guid.NewGuid():N}";
        var report = NewReport(reporterId);
        await store.SaveWithEventsAsync(
            report,
            [Entry(report, "hook", ReportEvents.Created(report, "https://shop.example", includeContactEmail: true))],
            Ct);

        await _db.ExecuteAsync(
            "CREATE TRIGGER refuse_outbox BEFORE UPDATE ON feedback_outbox BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            Ct);

        var refused = await Assert.ThrowsAsync<SqliteException>(() => store.AnonymizeReporterAsync(reporterId, Ct));
        Assert.Contains("refused", refused.Message, StringComparison.Ordinal);
        await _db.ExecuteAsync("DROP TRIGGER refuse_outbox;", Ct);

        Assert.Equal(1, (await store.AnonymizeReporterAsync(reporterId, Ct)).Reports);
        var claimed = Assert.Single(await store.ClaimPendingAsync("hook", 1, DateTimeOffset.UtcNow.AddSeconds(1), TimeSpan.FromMinutes(1), Ct));
        var data = JsonDocument.Parse(claimed.Entry.Payload).RootElement.GetProperty("data");
        Assert.Equal(JsonValueKind.Null, data.GetProperty("reporterId").ValueKind);
        Assert.Equal(JsonValueKind.Null, data.GetProperty("contactEmail").ValueKind);
    }

    [Fact]
    public async Task Writes_the_shared_schema_and_keeps_payload_bytes_exactly()
    {
        var store = await CreateStoreAsync(new SqliteFeedbackStoreOptions { TableName = "custom_reports" });
        var reportColumns = await _db.ReadColumnsAsync("custom_reports", Ct);
        var outboxColumns = await _db.ReadColumnsAsync("custom_reports_outbox", Ct);

        Assert.Equal(
            [
                "id:TEXT", "category:TEXT", "message:TEXT", "contact_email:TEXT", "page:TEXT",
                "reporter_id:TEXT", "user_agent:TEXT", "files:TEXT", "status:TEXT",
                "status_change_count:INTEGER", "created_at:TEXT", "resolved_at:TEXT", "resolution:TEXT",
            ],
            reportColumns);
        Assert.Equal(
            [
                "event_id:TEXT", "publisher:TEXT", "report_id:TEXT", "type:TEXT", "payload:TEXT",
                "state:TEXT", "attempts:INTEGER", "next_attempt_at:TEXT", "locked_until:TEXT",
                "lease:TEXT", "created_at:TEXT", "delivered_at:TEXT", "dead_at:TEXT", "last_error:TEXT",
            ],
            outboxColumns);

        var payload = "{\"specversion\":\"1.0\",\"type\":\"dev.earful.report.created.v1\",\"unicode\":\"café ✓\"}";
        var report = NewReport();
        await store.SaveWithEventsAsync(report, [Entry(report, "hook", payload)], Ct);
        var claimed = Assert.Single(await store.ClaimPendingAsync("hook", 1, DateTimeOffset.UtcNow.AddSeconds(1), TimeSpan.FromMinutes(1), Ct));
        Assert.Equal(payload, claimed.Entry.Payload);
    }

    [Fact]
    public async Task Refuses_invalid_options_and_registers_with_dependency_injection()
    {
        Assert.ThrowsAny<ArgumentException>(() => new SqliteFeedbackStore(""));
        Assert.Throws<ArgumentException>(() => new SqliteFeedbackStore(_db.ConnectionString, new SqliteFeedbackStoreOptions { TableName = "reports; DROP TABLE x" }));
        Assert.Throws<ArgumentException>(() => new SqliteFeedbackStore(_db.ConnectionString, new SqliteFeedbackStoreOptions { OutboxTableName = "bad.name" }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new SqliteFeedbackStore(_db.ConnectionString, new SqliteFeedbackStoreOptions { BusyTimeoutMs = -1 }));

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddEarful().AddSqliteFeedbackStore(_db.ConnectionString, o => o.TableName = "di_reports");
        await using var provider = services.BuildServiceProvider();
        Assert.IsType<SqliteFeedbackStore>(provider.GetRequiredService<IFeedbackStore>());
        Assert.IsType<SqliteFeedbackStore>(provider.GetRequiredService<ITriageStore>());
    }

    [Fact]
    public async Task Rejects_invalid_status_values()
    {
        var store = await CreateStoreAsync();
        var id = Guid.NewGuid();
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => store.SetStatusAsync(id, "closed", null, Ct));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => store.SetStatusWithEventsAsync(id, "closed", null, _ => [], Ct));
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public ValueTask DisposeAsync() => _db.DisposeAsync();
}
