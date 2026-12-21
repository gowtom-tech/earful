using Microsoft.Data.Sqlite;

namespace Earful.Sqlite;

/// <summary>Settings of <see cref="SqliteFeedbackStore"/>.</summary>
public sealed class SqliteFeedbackStoreOptions
{
    /// <summary>The report table name. Default "feedback_reports", shared with the TypeScript and Java adapters.</summary>
    public string TableName { get; set; } = "feedback_reports";

    /// <summary>
    /// The event outbox table (experimental). Default "feedback_outbox" next to the default report
    /// table, otherwise "&lt;table&gt;_outbox"; the same names as the TypeScript and Java adapters.
    /// </summary>
    public string? OutboxTableName { get; set; }

    /// <summary>SQLite busy timeout in milliseconds. Default 5000.</summary>
    public int BusyTimeoutMs { get; set; } = 5000;
}

#pragma warning disable EARFUL001 // because: the store implements the experimental event outbox; its stable triage members are unchanged

/// <summary>
/// Reports in one SQLite table, the same schema the TypeScript and Java adapters use, so all three
/// languages can share it. Call <see cref="EnsureSchemaAsync"/> at startup (or run <see cref="SchemaSql"/>
/// in your own migrations). It is also an event outbox (experimental): a report or status change and its
/// outbox rows are written inside a single <c>BEGIN IMMEDIATE</c> transaction.
/// </summary>
public sealed class SqliteFeedbackStore : IOutboxStore
{
    private const string Columns =
        "id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution";

    private readonly string _connectionString;
    private readonly string _table;
    private readonly string _indexName;
    private readonly string _outbox;
    private readonly int _busyTimeoutMs;

    /// <summary>Creates the store for <paramref name="connectionString"/>.</summary>
    /// <exception cref="ArgumentException">When the connection string is empty or a table name is not a plain identifier.</exception>
    /// <exception cref="ArgumentOutOfRangeException">When <see cref="SqliteFeedbackStoreOptions.BusyTimeoutMs"/> is negative.</exception>
    public SqliteFeedbackStore(string connectionString, SqliteFeedbackStoreOptions? options = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        var opts = options ?? new SqliteFeedbackStoreOptions();
        ArgumentOutOfRangeException.ThrowIfNegative(opts.BusyTimeoutMs);
        var table = SqliteSupport.ValidateIdentifier(opts.TableName, nameof(options));
        var outbox = SqliteSupport.ValidateIdentifier(
            opts.OutboxTableName ?? (table == "feedback_reports" ? "feedback_outbox" : table + "_outbox"),
            nameof(options));

        _connectionString = connectionString;
        _table = table;
        _indexName = table + "_status_created_idx";
        _outbox = outbox;
        _busyTimeoutMs = opts.BusyTimeoutMs;
    }

    /// <summary>
    /// The DDL <see cref="EnsureSchemaAsync"/> runs; idempotent. Matches the schema used by the
    /// TypeScript and Java SQLite adapters.
    /// </summary>
    public string SchemaSql => $"""
        CREATE TABLE IF NOT EXISTS {_table} (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          message TEXT NOT NULL,
          contact_email TEXT,
          page TEXT,
          reporter_id TEXT,
          user_agent TEXT,
          files TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'new',
          status_change_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          resolved_at TEXT,
          resolution TEXT
        );
        CREATE INDEX IF NOT EXISTS {_indexName} ON {_table} (status, created_at DESC);
        CREATE TABLE IF NOT EXISTS {_outbox} (
          event_id TEXT NOT NULL,
          publisher TEXT NOT NULL,
          report_id TEXT NOT NULL REFERENCES {_table} (id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          payload TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          locked_until TEXT NOT NULL DEFAULT '{SqliteSupport.Epoch}',
          lease TEXT,
          created_at TEXT NOT NULL,
          delivered_at TEXT,
          dead_at TEXT,
          last_error TEXT,
          PRIMARY KEY (event_id, publisher)
        );
        CREATE INDEX IF NOT EXISTS {_outbox}_due_idx ON {_outbox} (publisher, next_attempt_at) WHERE state = 'pending';
        """;

    /// <summary>Enables WAL mode and creates the tables and indexes if missing.</summary>
    public Task EnsureSchemaAsync(CancellationToken cancellationToken = default) =>
        SqliteSupport.EnsureSchemaAsync(_connectionString, _busyTimeoutMs, SchemaSql, cancellationToken);

    private string InsertReportSql => $"""
        INSERT INTO {_table} (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)
        VALUES ($id, $category, $message, $contact_email, $page, $reporter_id, $user_agent, $files, $status, $created_at, $resolved_at, $resolution)
        """;

    private string InsertOutboxSql => $"""
        INSERT INTO {_outbox} (event_id, publisher, report_id, type, payload, next_attempt_at, created_at)
        VALUES ($event_id, $publisher, $report_id, $type, $payload, $next_attempt_at, $created_at)
        """;

    private Task<SqliteConnection> OpenAsync(CancellationToken cancellationToken) =>
        SqliteSupport.OpenConnectionAsync(_connectionString, _busyTimeoutMs, cancellationToken);

    /// <inheritdoc />
    public async Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(report);
        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await InsertReportAsync(connection, report, cancellationToken).ConfigureAwait(false);
    }

    private async Task InsertReportAsync(SqliteConnection connection, FeedbackReport report, CancellationToken cancellationToken)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = InsertReportSql;
        command.Parameters.AddWithValue("$id", report.Id.ToString("D"));
        command.Parameters.AddWithValue("$category", report.Category);
        command.Parameters.AddWithValue("$message", report.Message);
        command.Parameters.AddWithValue("$contact_email", SqliteSupport.DbValue(report.ContactEmail));
        command.Parameters.AddWithValue("$page", SqliteSupport.DbValue(report.Page));
        command.Parameters.AddWithValue("$reporter_id", SqliteSupport.DbValue(report.ReporterId));
        command.Parameters.AddWithValue("$user_agent", SqliteSupport.DbValue(report.UserAgent));
        command.Parameters.AddWithValue("$files", SqliteSupport.SerializeFiles(report.Files));
        command.Parameters.AddWithValue("$status", report.Status);
        command.Parameters.AddWithValue("$created_at", SqliteSupport.FormatTimestamp(report.CreatedAt));
        command.Parameters.AddWithValue("$resolved_at", SqliteSupport.DbTimestamp(report.ResolvedAt));
        command.Parameters.AddWithValue("$resolution", SqliteSupport.DbValue(report.Resolution));
        await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private async Task InsertOutboxEntriesAsync(
        SqliteConnection connection, IReadOnlyList<OutboxEntry> entries, CancellationToken cancellationToken)
    {
        if (entries.Count == 0)
            return;

        await using var command = connection.CreateCommand();
        command.CommandText = InsertOutboxSql;
        var eventId = command.Parameters.Add("$event_id", SqliteType.Text);
        var publisher = command.Parameters.Add("$publisher", SqliteType.Text);
        var reportId = command.Parameters.Add("$report_id", SqliteType.Text);
        var type = command.Parameters.Add("$type", SqliteType.Text);
        var payload = command.Parameters.Add("$payload", SqliteType.Text);
        var nextAttemptAt = command.Parameters.Add("$next_attempt_at", SqliteType.Text);
        var createdAt = command.Parameters.Add("$created_at", SqliteType.Text);

        foreach (var entry in entries)
        {
            var created = SqliteSupport.FormatTimestamp(entry.CreatedAt);
            eventId.Value = entry.EventId;
            publisher.Value = entry.Publisher;
            reportId.Value = entry.ReportId.ToString("D");
            type.Value = entry.Type;
            payload.Value = entry.Payload;
            nextAttemptAt.Value = created;
            createdAt.Value = created;
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    /// <inheritdoc />
    public async Task SaveWithEventsAsync(FeedbackReport report, IReadOnlyList<OutboxEntry> entries, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(report);
        ArgumentNullException.ThrowIfNull(entries);
        if (entries.Count == 0)
        {
            await SaveAsync(report, cancellationToken).ConfigureAwait(false);
            return;
        }

        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await SqliteSupport.ExecuteImmediateTransactionAsync(
            connection,
            async ct =>
            {
                await InsertReportAsync(connection, report, ct).ConfigureAwait(false);
                await InsertOutboxEntriesAsync(connection, entries, ct).ConfigureAwait(false);
            },
            cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Updates the status and inserts the resulting deliveries inside a single <c>BEGIN IMMEDIATE</c>
    /// transaction, so the previous status and sequence number are exact.
    /// </summary>
    public async Task<bool> SetStatusWithEventsAsync(
        Guid id,
        string status,
        string? resolution,
        Func<StatusChange, IReadOnlyList<OutboxEntry>> entries,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(entries);
        if (!FeedbackStatus.IsValid(status))
            throw new ArgumentOutOfRangeException(nameof(status), status, "new | in_progress | declined | addressed | dismissed");

        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        return await SqliteSupport.ExecuteImmediateTransactionAsync(
            connection,
            ct => UpdateStatusWithEventsAsync(connection, id, status, resolution, entries, ct),
            cancellationToken).ConfigureAwait(false);
    }

    private async Task<bool> UpdateStatusWithEventsAsync(
        SqliteConnection connection,
        Guid id,
        string status,
        string? resolution,
        Func<StatusChange, IReadOnlyList<OutboxEntry>> entries,
        CancellationToken cancellationToken)
    {
        var current = await ReadStatusAsync(connection, id, cancellationToken).ConfigureAwait(false);
        if (current is null)
            return false;

        var (previous, count) = current.Value;
        var changedAt = DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        var written = entries(new StatusChange(id, previous, status, resolution, changedAt, count + 1));
        var resolvedAt = FeedbackStatus.IsOpen(status) ? (DateTimeOffset?)null : changedAt;

        await using (var update = connection.CreateCommand())
        {
            update.CommandText = $"""
                UPDATE {_table}
                SET status = $status, resolution = $resolution, resolved_at = $resolved_at, status_change_count = $count
                WHERE id = $id
                """;
            update.Parameters.AddWithValue("$id", id.ToString("D"));
            update.Parameters.AddWithValue("$status", status);
            update.Parameters.AddWithValue("$resolution", SqliteSupport.DbValue(resolution));
            update.Parameters.AddWithValue("$resolved_at", SqliteSupport.DbTimestamp(resolvedAt));
            update.Parameters.AddWithValue("$count", written.Count > 0 ? count + 1 : count);
            await update.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        await InsertOutboxEntriesAsync(connection, written, cancellationToken).ConfigureAwait(false);
        return true;
    }

    private async Task<(string Status, int ChangeCount)?> ReadStatusAsync(
        SqliteConnection connection, Guid id, CancellationToken cancellationToken)
    {
        await using var read = connection.CreateCommand();
        read.CommandText = $"SELECT status, status_change_count FROM {_table} WHERE id = $id";
        read.Parameters.AddWithValue("$id", id.ToString("D"));
        await using var reader = await read.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            return null;
        return (reader.GetString(0), reader.GetInt32(1));
    }

    /// <summary>
    /// Leases due deliveries inside a <c>BEGIN IMMEDIATE</c> transaction, so concurrent relays never
    /// claim the same delivery twice within its lease.
    /// </summary>
    public async Task<IReadOnlyList<ClaimedDelivery>> ClaimPendingAsync(
        string publisher, int limit, DateTimeOffset now, TimeSpan lease, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(publisher);
        if (limit <= 0)
            return [];

        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        return await SqliteSupport.ExecuteImmediateTransactionAsync(
            connection,
            ct => ClaimInTransactionAsync(connection, publisher, limit, now, lease, ct),
            cancellationToken).ConfigureAwait(false);
    }

    private async Task<IReadOnlyList<ClaimedDelivery>> ClaimInTransactionAsync(
        SqliteConnection connection,
        string publisher,
        int limit,
        DateTimeOffset now,
        TimeSpan lease,
        CancellationToken cancellationToken)
    {
        var nowIso = SqliteSupport.FormatTimestamp(now);
        var lockedUntilIso = SqliteSupport.FormatTimestamp(now + lease);
        var token = Guid.NewGuid().ToString("D");
        var claimed = await ReadDueDeliveriesAsync(connection, publisher, nowIso, limit, token, cancellationToken)
            .ConfigureAwait(false);
        if (claimed.Count == 0)
            return claimed;

        await LeaseDeliveriesAsync(connection, publisher, lockedUntilIso, token, claimed, cancellationToken)
            .ConfigureAwait(false);
        return claimed;
    }

    private async Task<List<ClaimedDelivery>> ReadDueDeliveriesAsync(
        SqliteConnection connection,
        string publisher,
        string nowIso,
        int limit,
        string token,
        CancellationToken cancellationToken)
    {
        var claimed = new List<ClaimedDelivery>();
        await using var select = connection.CreateCommand();
        select.CommandText = $"""
            SELECT event_id, publisher, type, report_id, payload, created_at, attempts
            FROM {_outbox}
            WHERE publisher = $publisher AND state = 'pending' AND next_attempt_at <= $now AND locked_until <= $now
            ORDER BY created_at, event_id
            LIMIT $limit
            """;
        select.Parameters.AddWithValue("$publisher", publisher);
        select.Parameters.AddWithValue("$now", nowIso);
        select.Parameters.AddWithValue("$limit", limit);
        await using var reader = await select.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            var entry = new OutboxEntry(
                reader.GetString(0),
                reader.GetString(1),
                reader.GetString(2),
                Guid.Parse(reader.GetString(3)),
                reader.GetString(4),
                SqliteSupport.ParseTimestamp(reader.GetString(5)));
            claimed.Add(new ClaimedDelivery(entry, reader.GetInt32(6) + 1, token));
        }

        return claimed;
    }

    private async Task LeaseDeliveriesAsync(
        SqliteConnection connection,
        string publisher,
        string lockedUntilIso,
        string token,
        List<ClaimedDelivery> claimed,
        CancellationToken cancellationToken)
    {
        await using var update = connection.CreateCommand();
        update.CommandText = $"""
            UPDATE {_outbox}
            SET attempts = attempts + 1, locked_until = $locked_until, lease = $lease
            WHERE event_id = $event_id AND publisher = $publisher
            """;
        var eventId = update.Parameters.Add("$event_id", SqliteType.Text);
        update.Parameters.AddWithValue("$publisher", publisher);
        update.Parameters.AddWithValue("$locked_until", lockedUntilIso);
        update.Parameters.AddWithValue("$lease", token);
        foreach (var item in claimed)
        {
            eventId.Value = item.Entry.EventId;
            await update.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private async Task<bool> MarkAsync(
        string eventId,
        string publisher,
        string lease,
        string setClause,
        Action<SqliteParameterCollection>? addParameters,
        CancellationToken cancellationToken)
    {
        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"""
            UPDATE {_outbox}
            SET {setClause}, locked_until = '{SqliteSupport.Epoch}', lease = NULL
            WHERE event_id = $event_id AND publisher = $publisher AND state = 'pending' AND lease = $lease
            """;
        command.Parameters.AddWithValue("$event_id", eventId);
        command.Parameters.AddWithValue("$publisher", publisher);
        command.Parameters.AddWithValue("$lease", lease);
        addParameters?.Invoke(command.Parameters);
        return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false) > 0;
    }

    /// <inheritdoc />
    public Task<bool> MarkDeliveredAsync(
        string eventId, string publisher, string lease, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        MarkAsync(
            eventId,
            publisher,
            lease,
            "state = 'delivered', delivered_at = $at, next_attempt_at = NULL, last_error = NULL",
            p => p.AddWithValue("$at", SqliteSupport.FormatTimestamp(at)),
            cancellationToken);

    /// <inheritdoc />
    public Task<bool> MarkFailedAsync(
        string eventId, string publisher, string lease, string lastError, DateTimeOffset nextAttemptAt, CancellationToken cancellationToken = default) =>
        MarkAsync(
            eventId,
            publisher,
            lease,
            "next_attempt_at = $next_attempt_at, last_error = $last_error",
            p =>
            {
                p.AddWithValue("$next_attempt_at", SqliteSupport.FormatTimestamp(nextAttemptAt));
                p.AddWithValue("$last_error", lastError);
            },
            cancellationToken);

    /// <inheritdoc />
    public Task<bool> MarkDeadAsync(
        string eventId, string publisher, string lease, string lastError, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        MarkAsync(
            eventId,
            publisher,
            lease,
            "state = 'dead', dead_at = $at, next_attempt_at = NULL, last_error = $last_error",
            p =>
            {
                p.AddWithValue("$at", SqliteSupport.FormatTimestamp(at));
                p.AddWithValue("$last_error", lastError);
            },
            cancellationToken);

    /// <inheritdoc />
    public Task<bool> ReleaseAsync(string eventId, string publisher, string lease, CancellationToken cancellationToken = default) =>
        MarkAsync(eventId, publisher, lease, "attempts = attempts - 1", null, cancellationToken);

    /// <inheritdoc />
    public async Task<int> RedriveAsync(RedriveFilter filter, DateTimeOffset now, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(filter);
        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"""
            UPDATE {_outbox}
            SET state = 'pending', attempts = 0, next_attempt_at = $now, locked_until = '{SqliteSupport.Epoch}', lease = NULL, dead_at = NULL
            WHERE state = 'dead' AND ($publisher IS NULL OR publisher = $publisher) AND ($event_id IS NULL OR event_id = $event_id)
            """;
        command.Parameters.AddWithValue("$publisher", SqliteSupport.DbValue(filter.Publisher));
        command.Parameters.AddWithValue("$event_id", SqliteSupport.DbValue(filter.EventId));
        command.Parameters.AddWithValue("$now", SqliteSupport.FormatTimestamp(now));
        return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async Task<int> PurgeDeliveredAsync(DateTimeOffset before, CancellationToken cancellationToken = default)
    {
        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"DELETE FROM {_outbox} WHERE state = 'delivered' AND delivered_at < $before";
        command.Parameters.AddWithValue("$before", SqliteSupport.FormatTimestamp(before));
        return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async Task<OutboxStats> GetOutboxStatsAsync(string publisher, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(publisher);
        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"""
            SELECT state, COUNT(*), MIN(created_at) FROM {_outbox}
            WHERE publisher = $publisher AND state IN ('pending', 'dead')
            GROUP BY state
            """;
        command.Parameters.AddWithValue("$publisher", publisher);
        long pending = 0;
        long dead = 0;
        DateTimeOffset? oldest = null;
        await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            if (reader.GetString(0) == "pending")
            {
                pending = reader.GetInt64(1);
                oldest = reader.IsDBNull(2) ? null : SqliteSupport.ParseTimestamp(reader.GetString(2));
            }
            else
            {
                dead = reader.GetInt64(1);
            }
        }

        return new OutboxStats(pending, dead, oldest);
    }

    /// <inheritdoc />
    public async Task<IReadOnlyList<FeedbackReport>> ListAsync(string? status = null, int limit = 50, CancellationToken cancellationToken = default)
    {
        if (limit <= 0)
            return [];

        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"""
            SELECT {Columns} FROM {_table}
            WHERE ($status IS NULL OR status = $status)
            ORDER BY created_at DESC
            LIMIT $limit
            """;
        command.Parameters.AddWithValue("$status", SqliteSupport.DbValue(status));
        command.Parameters.AddWithValue("$limit", limit);
        return await ReadAllAsync(command, cancellationToken).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async Task<FeedbackReport?> FindAsync(string idOrPrefix, CancellationToken cancellationToken = default)
    {
        var prefix = ReportRef.ToIdPrefix(idOrPrefix);
        if (prefix is null)
            return null;

        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"SELECT {Columns} FROM {_table} WHERE id LIKE $prefix LIMIT 2";
        command.Parameters.AddWithValue("$prefix", prefix + "%");
        var matches = await ReadAllAsync(command, cancellationToken).ConfigureAwait(false);
        return matches.Count == 1 ? matches[0] : null;
    }

    /// <inheritdoc />
    public async Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default)
    {
        if (!FeedbackStatus.IsValid(status))
            throw new ArgumentOutOfRangeException(nameof(status), status, "new | in_progress | declined | addressed | dismissed");

        // With events off there is nothing to number, so this needs neither the change count nor
        // the outbox, and works on a table the events migration has not reached.
        var resolvedAt = FeedbackStatus.IsOpen(status)
            ? (DateTimeOffset?)null
            : DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"UPDATE {_table} SET status = $status, resolution = $resolution, resolved_at = $resolved_at WHERE id = $id";
        command.Parameters.AddWithValue("$id", id.ToString("D"));
        command.Parameters.AddWithValue("$status", status);
        command.Parameters.AddWithValue("$resolution", SqliteSupport.DbValue(resolution));
        command.Parameters.AddWithValue("$resolved_at", SqliteSupport.DbTimestamp(resolvedAt));
        return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false) == 1;
    }

    /// <inheritdoc />
    public async Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(reporterId);
        await using var connection = await OpenAsync(cancellationToken).ConfigureAwait(false);
        return await SqliteSupport.ExecuteImmediateTransactionAsync(
            connection,
            ct => AnonymizeInTransactionAsync(connection, reporterId, ct),
            cancellationToken).ConfigureAwait(false);
    }

    private async Task<AnonymizeResult> AnonymizeInTransactionAsync(
        SqliteConnection connection, string reporterId, CancellationToken cancellationToken)
    {
        var (reportCount, fileKeys) = await ReadReporterFilesAsync(connection, reporterId, cancellationToken)
            .ConfigureAwait(false);
        if (reportCount == 0)
            return new AnonymizeResult(0, []);

        if (await OutboxTableExistsAsync(connection, cancellationToken).ConfigureAwait(false))
            await AnonymizeEventsAsync(connection, reporterId, cancellationToken).ConfigureAwait(false);

        await ClearReporterFieldsAsync(connection, reporterId, cancellationToken).ConfigureAwait(false);
        return new AnonymizeResult(reportCount, fileKeys);
    }

    private async Task<bool> OutboxTableExistsAsync(SqliteConnection connection, CancellationToken cancellationToken)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $name";
        command.Parameters.AddWithValue("$name", _outbox);
        return await command.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false) is not null;
    }

    private async Task<(int Count, List<string> FileKeys)> ReadReporterFilesAsync(
        SqliteConnection connection, string reporterId, CancellationToken cancellationToken)
    {
        var count = 0;
        var keys = new List<string>();
        await using var command = connection.CreateCommand();
        command.CommandText = $"SELECT files FROM {_table} WHERE reporter_id = $reporter_id";
        command.Parameters.AddWithValue("$reporter_id", reporterId);
        await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            count++;
            keys.AddRange(SqliteSupport.ParseFiles(reader.GetString(0)).Select(f => f.Key));
        }

        return (count, keys);
    }

    private async Task AnonymizeEventsAsync(
        SqliteConnection connection, string reporterId, CancellationToken cancellationToken)
    {
        var scrubbed = new List<(string EventId, string Publisher, string Payload)>();
        await using (var read = connection.CreateCommand())
        {
            read.CommandText = $"""
                SELECT event_id, publisher, payload FROM {_outbox}
                WHERE report_id IN (SELECT id FROM {_table} WHERE reporter_id = $reporter_id)
                """;
            read.Parameters.AddWithValue("$reporter_id", reporterId);
            await using var reader = await read.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                scrubbed.Add((reader.GetString(0), reader.GetString(1), ReportEvents.Anonymize(reader.GetString(2))));
            }
        }

        if (scrubbed.Count == 0)
            return;

        await using var update = connection.CreateCommand();
        update.CommandText = $"UPDATE {_outbox} SET payload = $payload WHERE event_id = $event_id AND publisher = $publisher";
        var payload = update.Parameters.Add("$payload", SqliteType.Text);
        var eventId = update.Parameters.Add("$event_id", SqliteType.Text);
        var publisher = update.Parameters.Add("$publisher", SqliteType.Text);
        foreach (var item in scrubbed)
        {
            payload.Value = item.Payload;
            eventId.Value = item.EventId;
            publisher.Value = item.Publisher;
            await update.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }
    }

    private async Task ClearReporterFieldsAsync(
        SqliteConnection connection, string reporterId, CancellationToken cancellationToken)
    {
        await using var update = connection.CreateCommand();
        update.CommandText = $"""
            UPDATE {_table}
            SET reporter_id = NULL, contact_email = NULL, user_agent = NULL, files = '[]'
            WHERE reporter_id = $reporter_id
            """;
        update.Parameters.AddWithValue("$reporter_id", reporterId);
        await update.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    private static async Task<IReadOnlyList<FeedbackReport>> ReadAllAsync(SqliteCommand command, CancellationToken cancellationToken)
    {
        var reports = new List<FeedbackReport>();
        await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            reports.Add(ReadReport(reader));
        }

        return reports;
    }

    private static FeedbackReport ReadReport(SqliteDataReader reader)
    {
        string? Nullable(int i) => reader.IsDBNull(i) ? null : reader.GetString(i);
        return new FeedbackReport
        {
            Id = Guid.Parse(reader.GetString(0)),
            Category = reader.GetString(1),
            Message = reader.GetString(2),
            ContactEmail = Nullable(3),
            Page = Nullable(4),
            ReporterId = Nullable(5),
            UserAgent = Nullable(6),
            Files = SqliteSupport.ParseFiles(reader.GetString(7)),
            Status = reader.GetString(8),
            CreatedAt = SqliteSupport.ParseTimestamp(reader.GetString(9)),
            ResolvedAt = reader.IsDBNull(10) ? null : SqliteSupport.ParseTimestamp(reader.GetString(10)),
            Resolution = Nullable(11),
        };
    }
}

#pragma warning restore EARFUL001
