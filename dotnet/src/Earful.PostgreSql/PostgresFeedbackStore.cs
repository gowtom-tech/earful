using System.Text.Json;
using System.Text.RegularExpressions;
using Earful;
using Earful.PostgreSql;
using Npgsql;
using NpgsqlTypes;

namespace Earful.PostgreSql
{
    /// <summary>Settings of <see cref="PostgresFeedbackStore"/>.</summary>
    public sealed class PostgresFeedbackStoreOptions
    {
        /// <summary>The table, optionally schema-qualified. Default "feedback_reports", shared with the TypeScript adapter.</summary>
        public string TableName { get; set; } = "feedback_reports";

        /// <summary>
        /// The event outbox table (experimental). Default "feedback_outbox" next to the default report
        /// table, otherwise "&lt;table&gt;_outbox"; the same names as the TypeScript adapter.
        /// </summary>
        public string? OutboxTableName { get; set; }
    }

#pragma warning disable EARFUL001 // because: the store implements the experimental event outbox; its stable triage members are unchanged


    /// <summary>
    /// Reports in one table, the same schema the TypeScript adapter uses, so both languages can share
    /// it. Call <see cref="EnsureSchemaAsync"/> at startup (or run the SQL it issues in your own migrations).
    /// It is also an event outbox (experimental): a report or status change and its outbox rows are
    /// written by one SQL statement, which is one transaction, as in the TypeScript adapter.
    /// </summary>
    public sealed partial class PostgresFeedbackStore : IOutboxStore
    {
        private const string Epoch = "1970-01-01T00:00:00.000Z";
        private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
        private readonly NpgsqlDataSource _dataSource;
        private readonly string _table;
        private readonly string _indexName;
        private readonly string _outbox;

        /// <summary>Creates the store over <paramref name="dataSource"/>.</summary>
        public PostgresFeedbackStore(NpgsqlDataSource dataSource, PostgresFeedbackStoreOptions? options = null)
        {
            _dataSource = dataSource ?? throw new ArgumentNullException(nameof(dataSource));
            var table = (options ?? new PostgresFeedbackStoreOptions()).TableName;
            if (!Identifier().IsMatch(table))
                throw new ArgumentException($"Not a plain table name: {table}", nameof(options));
            _table = table;
            _indexName = table.Replace('.', '_') + "_status_created_idx";
            var outbox = (options ?? new PostgresFeedbackStoreOptions()).OutboxTableName ?? (table == "feedback_reports" ? "feedback_outbox" : table + "_outbox");
            if (!Identifier().IsMatch(outbox))
                throw new ArgumentException($"Not a plain table name: {outbox}", nameof(options));
            _outbox = outbox;
        }

        /// <summary>
        /// The DDL <see cref="EnsureSchemaAsync"/> runs; idempotent. It upgrades a table made by an
        /// earlier version: it adds the status_change_count column and creates the outbox table.
        /// </summary>
        public string SchemaSql => $"""
            CREATE TABLE IF NOT EXISTS {_table} (
              id uuid PRIMARY KEY,
              category text NOT NULL,
              message text NOT NULL,
              contact_email text,
              page text,
              reporter_id text,
              user_agent text,
              files jsonb NOT NULL DEFAULT '[]'::jsonb,
              status text NOT NULL DEFAULT 'new',
              created_at timestamptz NOT NULL DEFAULT now(),
              resolved_at timestamptz,
              resolution text
            );
            CREATE INDEX IF NOT EXISTS {_indexName} ON {_table} (status, created_at DESC);
            ALTER TABLE {_table} ADD COLUMN IF NOT EXISTS status_change_count integer NOT NULL DEFAULT 0;
            CREATE TABLE IF NOT EXISTS {_outbox} (
              event_id text NOT NULL,
              publisher text NOT NULL,
              report_id uuid NOT NULL REFERENCES {_table} (id) ON DELETE CASCADE,
              type text NOT NULL,
              payload text NOT NULL,
              state text NOT NULL DEFAULT 'pending',
              attempts integer NOT NULL DEFAULT 0,
              next_attempt_at timestamptz,
              locked_until timestamptz NOT NULL DEFAULT '{Epoch}',
              lease text,
              created_at timestamptz NOT NULL,
              delivered_at timestamptz,
              dead_at timestamptz,
              last_error text,
              PRIMARY KEY (event_id, publisher)
            );
            CREATE INDEX IF NOT EXISTS {_outbox.Replace('.', '_')}_due_idx ON {_outbox} (publisher, next_attempt_at) WHERE state = 'pending';
            """;

        /// <summary>Creates the table and index if missing.</summary>
        public async Task EnsureSchemaAsync(CancellationToken cancellationToken = default)
        {
            await using var command = _dataSource.CreateCommand(SchemaSql);
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        private string InsertReport => $"""
            INSERT INTO {_table} (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            """;

        /// <inheritdoc />
        public async Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(report);
            await using var command = _dataSource.CreateCommand(InsertReport);
            AddReportParameters(command, report);
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        private static void AddReportParameters(NpgsqlCommand command, FeedbackReport report)
        {
            command.Parameters.Add(new NpgsqlParameter { Value = report.Id });
            command.Parameters.Add(new NpgsqlParameter { Value = report.Category });
            command.Parameters.Add(new NpgsqlParameter { Value = report.Message });
            command.Parameters.Add(Text(report.ContactEmail));
            command.Parameters.Add(Text(report.Page));
            command.Parameters.Add(Text(report.ReporterId));
            command.Parameters.Add(Text(report.UserAgent));
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Jsonb, Value = JsonSerializer.Serialize(report.Files, Json) });
            command.Parameters.Add(new NpgsqlParameter { Value = report.Status });
            command.Parameters.Add(new NpgsqlParameter { Value = report.CreatedAt.ToUniversalTime() });
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)report.ResolvedAt?.ToUniversalTime() ?? DBNull.Value });
            command.Parameters.Add(Text(report.Resolution));
        }

        /// <summary>The deliveries as one JSON text parameter, the same shape the TypeScript adapter sends.</summary>
        private static NpgsqlParameter EntriesJson(IReadOnlyList<OutboxEntry> entries) => Text(JsonSerializer.Serialize(
            entries.Select(e => new Dictionary<string, string>
            {
                ["event_id"] = e.EventId,
                ["publisher"] = e.Publisher,
                ["type"] = e.Type,
                ["payload"] = e.Payload,
                ["created_at"] = e.CreatedAt.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture),
            })));

        private string InsertEntries(string from, int parameter) => $"""
            INSERT INTO {_outbox} (event_id, publisher, report_id, type, payload, next_attempt_at, created_at)
            SELECT e.event_id, e.publisher, {from}.id, e.type, e.payload, e.created_at, e.created_at
            FROM {from}, json_to_recordset(${parameter}::text::json) AS e(event_id text, publisher text, type text, payload text, created_at timestamptz)
            """;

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

            // One statement: the report and its deliveries are written together or not at all.
            await using var command = _dataSource.CreateCommand($"WITH r AS ({InsertReport} RETURNING id) {InsertEntries("r", 13)}");
            AddReportParameters(command, report);
            command.Parameters.Add(EntriesJson(entries));
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        /// <summary>
        /// Optimistic: reads the status and change count, then updates only if neither moved, in the same
        /// statement as the deliveries, so the previous status and the sequence are exact.
        /// </summary>
        public async Task<bool> SetStatusWithEventsAsync(
            Guid id, string status, string? resolution, Func<StatusChange, IReadOnlyList<OutboxEntry>> entries, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(entries);
            if (!FeedbackStatus.IsValid(status))
                throw new ArgumentOutOfRangeException(nameof(status), status, "new | in_progress | declined | addressed | dismissed");
            for (var attempt = 0; attempt < 10; attempt++)
            {
                string previous;
                int count;
                await using (var read = _dataSource.CreateCommand($"SELECT status, status_change_count FROM {_table} WHERE id = $1"))
                {
                    read.Parameters.Add(new NpgsqlParameter { Value = id });
                    await using var reader = await read.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                    if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                        return false;
                    previous = reader.GetString(0);
                    count = reader.GetInt32(1);
                }

                var changedAt = DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                var written = entries(new StatusChange(id, previous, status, resolution, changedAt, count + 1));
                var update = $"""
                    UPDATE {_table}
                    SET status = $2, resolution = $3, resolved_at = $4, status_change_count = $5
                    WHERE id = $1 AND status = $6 AND status_change_count = $7
                    RETURNING id
                    """;
                await using var command = _dataSource.CreateCommand(written.Count == 0 ? update : $"WITH u AS ({update}) {InsertEntries("u", 8)}");
                command.Parameters.Add(new NpgsqlParameter { Value = id });
                command.Parameters.Add(new NpgsqlParameter { Value = status });
                command.Parameters.Add(Text(resolution));
                command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = FeedbackStatus.IsOpen(status) ? DBNull.Value : changedAt.UtcDateTime });
                command.Parameters.Add(new NpgsqlParameter { Value = written.Count > 0 ? count + 1 : count });
                command.Parameters.Add(new NpgsqlParameter { Value = previous });
                command.Parameters.Add(new NpgsqlParameter { Value = count });
                if (written.Count > 0)
                    command.Parameters.Add(EntriesJson(written));
                if (await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false) > 0)
                    return true;
            }

            throw new InvalidOperationException($"The status of report {id} kept changing underneath; try again.");
        }

        /// <summary>
        /// Leases due deliveries with FOR UPDATE SKIP LOCKED, so concurrent relays each take different rows
        /// and never wait on each other.
        /// </summary>
        public async Task<IReadOnlyList<ClaimedDelivery>> ClaimPendingAsync(
            string publisher, int limit, DateTimeOffset now, TimeSpan lease, CancellationToken cancellationToken = default)
        {
            await using var command = _dataSource.CreateCommand($"""
                UPDATE {_outbox} AS o SET attempts = o.attempts + 1, locked_until = $4, lease = $5
                FROM (
                  SELECT event_id, publisher FROM {_outbox}
                  WHERE publisher = $1 AND state = 'pending' AND next_attempt_at <= $2 AND locked_until <= $2
                  ORDER BY created_at, event_id
                  LIMIT $3
                  FOR UPDATE SKIP LOCKED
                ) AS due
                WHERE o.event_id = due.event_id AND o.publisher = due.publisher
                RETURNING o.event_id, o.publisher, o.type, o.report_id, o.payload, o.created_at, o.attempts
                """);
            var token = Guid.NewGuid().ToString();
            command.Parameters.Add(Text(publisher));
            command.Parameters.Add(new NpgsqlParameter { Value = now.UtcDateTime });
            command.Parameters.Add(new NpgsqlParameter { Value = limit });
            command.Parameters.Add(new NpgsqlParameter { Value = (now + lease).UtcDateTime });
            command.Parameters.Add(Text(token));
            var claimed = new List<ClaimedDelivery>();
            await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                claimed.Add(new ClaimedDelivery(
                    new OutboxEntry(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetGuid(3), reader.GetString(4),
                        new DateTimeOffset(reader.GetDateTime(5), TimeSpan.Zero)),
                    reader.GetInt32(6),
                    token));
            }

            return [.. claimed.OrderBy(c => c.Entry.CreatedAt).ThenBy(c => c.Entry.EventId, StringComparer.Ordinal)];
        }

        /// <summary>Updates the delivery only while it is pending under <paramref name="lease"/>; $4 and on are <paramref name="values"/>.</summary>
        private async Task<bool> MarkAsync(string eventId, string publisher, string lease, string set, CancellationToken cancellationToken, params NpgsqlParameter[] values)
        {
            await using var command = _dataSource.CreateCommand($"""
                UPDATE {_outbox} SET {set}, locked_until = '{Epoch}', lease = NULL
                WHERE event_id = $1 AND publisher = $2 AND state = 'pending' AND lease = $3
                """);
            command.Parameters.Add(Text(eventId));
            command.Parameters.Add(Text(publisher));
            command.Parameters.Add(Text(lease));
            command.Parameters.AddRange(values);
            return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false) > 0;
        }

        /// <inheritdoc />
        public Task<bool> MarkDeliveredAsync(string eventId, string publisher, string lease, DateTimeOffset at, CancellationToken cancellationToken = default) =>
            MarkAsync(eventId, publisher, lease, "state = 'delivered', delivered_at = $4, next_attempt_at = NULL, last_error = NULL", cancellationToken,
                new NpgsqlParameter { Value = at.UtcDateTime });

        /// <inheritdoc />
        public Task<bool> MarkFailedAsync(
            string eventId, string publisher, string lease, string lastError, DateTimeOffset nextAttemptAt, CancellationToken cancellationToken = default) =>
            MarkAsync(eventId, publisher, lease, "next_attempt_at = $4, last_error = $5", cancellationToken,
                new NpgsqlParameter { Value = nextAttemptAt.UtcDateTime }, Text(lastError));

        /// <inheritdoc />
        public Task<bool> MarkDeadAsync(string eventId, string publisher, string lease, string lastError, DateTimeOffset at, CancellationToken cancellationToken = default) =>
            MarkAsync(eventId, publisher, lease, "state = 'dead', dead_at = $4, next_attempt_at = NULL, last_error = $5", cancellationToken,
                new NpgsqlParameter { Value = at.UtcDateTime }, Text(lastError));

        /// <inheritdoc />
        public Task<bool> ReleaseAsync(string eventId, string publisher, string lease, CancellationToken cancellationToken = default) =>
            MarkAsync(eventId, publisher, lease, "attempts = attempts - 1", cancellationToken);

        /// <inheritdoc />
        public async Task<int> RedriveAsync(RedriveFilter filter, DateTimeOffset now, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(filter);
            await using var command = _dataSource.CreateCommand($"""
                UPDATE {_outbox} SET state = 'pending', attempts = 0, next_attempt_at = $3, locked_until = '{Epoch}', dead_at = NULL
                WHERE state = 'dead' AND ($1::text IS NULL OR publisher = $1) AND ($2::text IS NULL OR event_id = $2)
                """);
            command.Parameters.Add(Text(filter.Publisher));
            command.Parameters.Add(Text(filter.EventId));
            command.Parameters.Add(new NpgsqlParameter { Value = now.UtcDateTime });
            return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        /// <inheritdoc />
        public async Task<int> PurgeDeliveredAsync(DateTimeOffset before, CancellationToken cancellationToken = default)
        {
            await using var command = _dataSource.CreateCommand($"DELETE FROM {_outbox} WHERE state = 'delivered' AND delivered_at < $1");
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = before.UtcDateTime });
            return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        /// <inheritdoc />
        public async Task<OutboxStats> GetOutboxStatsAsync(string publisher, CancellationToken cancellationToken = default)
        {
            await using var command = _dataSource.CreateCommand($"""
                SELECT state, count(*), min(created_at) FROM {_outbox}
                WHERE publisher = $1 AND state IN ('pending', 'dead') GROUP BY state
                """);
            command.Parameters.Add(Text(publisher));
            long pending = 0, dead = 0;
            DateTimeOffset? oldest = null;
            await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                if (reader.GetString(0) == "pending")
                {
                    pending = reader.GetInt64(1);
                    oldest = new DateTimeOffset(reader.GetDateTime(2), TimeSpan.Zero);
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
            await using var command = _dataSource.CreateCommand(
                $"SELECT {Columns} FROM {_table} WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT $2");
            command.Parameters.Add(Text(status));
            command.Parameters.Add(new NpgsqlParameter { Value = limit });
            return await ReadAllAsync(command, cancellationToken).ConfigureAwait(false);
        }

        /// <inheritdoc />
        public async Task<FeedbackReport?> FindAsync(string idOrPrefix, CancellationToken cancellationToken = default)
        {
            var prefix = ReportRef.ToIdPrefix(idOrPrefix);
            if (prefix is null)
                return null;
            await using var command = _dataSource.CreateCommand($"SELECT {Columns} FROM {_table} WHERE id::text LIKE $1 LIMIT 2");
            command.Parameters.Add(new NpgsqlParameter { Value = prefix + "%" });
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
            await using var command = _dataSource.CreateCommand(
                $"UPDATE {_table} SET status = $2, resolution = $3, resolved_at = CASE WHEN $2 IN ('new', 'in_progress') THEN NULL ELSE now() END WHERE id = $1");
            command.Parameters.Add(new NpgsqlParameter { Value = id });
            command.Parameters.Add(new NpgsqlParameter { Value = status });
            command.Parameters.Add(Text(resolution));
            return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false) == 1;
        }

        /// <inheritdoc />
        public async Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(reporterId);
            // Without the outbox table (events never set up) there are no events to scrub, and account
            // deletion must not fail for it.
            bool events;
            await using (var present = _dataSource.CreateCommand("SELECT to_regclass($1) IS NOT NULL"))
            {
                present.Parameters.Add(Text(_outbox));
                events = (bool)(await present.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false))!;
            }

            // Events first: once the reports forget their reporter, nothing finds these events by
            // reporter again, so a failure here must leave the reports as they were for a retry to find.
            if (events)
            {
                await AnonymizeEventsAsync($"SELECT id FROM {_table} WHERE reporter_id = $1", new NpgsqlParameter { Value = reporterId }, cancellationToken)
                    .ConfigureAwait(false);
            }

            // The CTE reads the file lists before the update clears them.
            await using var command = _dataSource.CreateCommand($"""
                WITH old AS (SELECT id, files FROM {_table} WHERE reporter_id = $1 FOR UPDATE)
                UPDATE {_table} AS t
                SET reporter_id = NULL, contact_email = NULL, user_agent = NULL, files = '[]'::jsonb
                FROM old WHERE t.id = old.id
                RETURNING old.files::text, old.id
                """);
            command.Parameters.Add(new NpgsqlParameter { Value = reporterId });
            var keys = new List<string>();
            var ids = new List<Guid>();
            await using (var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false))
            {
                while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    keys.AddRange(ParseFiles(reader.GetString(0)).Select(f => f.Key));
                    ids.Add(reader.GetGuid(1));
                }
            }

            // Again, for events written between the two statements.
            if (events && ids.Count > 0)
                await AnonymizeEventsAsync("SELECT unnest($1)", new NpgsqlParameter { Value = ids.ToArray() }, cancellationToken).ConfigureAwait(false);
            return new AnonymizeResult(ids.Count, keys);
        }

        /// <summary>
        /// Events still in the outbox for the reports <paramref name="reports"/> selects (with $1 =
        /// <paramref name="parameter"/>) lose the same fields. Separate statements: the payloads are
        /// rebuilt in the canonical form both languages write, which SQL cannot do. Running it again is harmless.
        /// </summary>
        private async Task AnonymizeEventsAsync(string reports, NpgsqlParameter parameter, CancellationToken cancellationToken)
        {
            var scrubbed = new List<Dictionary<string, string>>();
            await using (var read = _dataSource.CreateCommand($"SELECT event_id, publisher, payload FROM {_outbox} WHERE report_id IN ({reports})"))
            {
                read.Parameters.Add(parameter);
                await using var reader = await read.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    scrubbed.Add(new Dictionary<string, string>
                    {
                        ["event_id"] = reader.GetString(0),
                        ["publisher"] = reader.GetString(1),
                        ["payload"] = ReportEvents.Anonymize(reader.GetString(2)),
                    });
                }
            }

            if (scrubbed.Count == 0)
                return;
            await using var update = _dataSource.CreateCommand($"""
                UPDATE {_outbox} AS o SET payload = s.payload
                FROM json_to_recordset($1::text::json) AS s(event_id text, publisher text, payload text)
                WHERE o.event_id = s.event_id AND o.publisher = s.publisher
                """);
            update.Parameters.Add(Text(JsonSerializer.Serialize(scrubbed)));
            await update.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        private const string Columns =
            "id, category, message, contact_email, page, reporter_id, user_agent, files::text, status, created_at, resolved_at, resolution";

        private static async Task<IReadOnlyList<FeedbackReport>> ReadAllAsync(NpgsqlCommand command, CancellationToken cancellationToken)
        {
            var reports = new List<FeedbackReport>();
            await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                string? Nullable(int i) => reader.IsDBNull(i) ? null : reader.GetString(i);
                reports.Add(new FeedbackReport
                {
                    Id = reader.GetGuid(0),
                    Category = reader.GetString(1),
                    Message = reader.GetString(2),
                    ContactEmail = Nullable(3),
                    Page = Nullable(4),
                    ReporterId = Nullable(5),
                    UserAgent = Nullable(6),
                    Files = ParseFiles(reader.GetString(7)),
                    Status = reader.GetString(8),
                    CreatedAt = new DateTimeOffset(reader.GetDateTime(9), TimeSpan.Zero),
                    ResolvedAt = reader.IsDBNull(10) ? null : new DateTimeOffset(reader.GetDateTime(10), TimeSpan.Zero),
                    Resolution = Nullable(11),
                });
            }

            return reports;
        }

        private static List<StoredFile> ParseFiles(string json) => JsonSerializer.Deserialize<List<StoredFile>>(json, Json) ?? [];

        private static NpgsqlParameter Text(string? value) => new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)value ?? DBNull.Value };

        [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$")]
        internal static partial Regex Identifier();
    }

#pragma warning restore EARFUL001
}

namespace Microsoft.Extensions.DependencyInjection
{
    /// <summary>Registers the PostgreSQL store.</summary>
    public static class PostgresEarfulBuilderExtensions
    {
        /// <summary>Stores reports in PostgreSQL. Call <see cref="PostgresFeedbackStore.EnsureSchemaAsync"/> at startup or migrate yourself.</summary>
        public static EarfulBuilder AddPostgresFeedbackStore(
            this EarfulBuilder builder, Func<IServiceProvider, NpgsqlDataSource> dataSource, Action<PostgresFeedbackStoreOptions>? configure = null)
        {
            ArgumentNullException.ThrowIfNull(builder);
            ArgumentNullException.ThrowIfNull(dataSource);
            var options = new PostgresFeedbackStoreOptions();
            configure?.Invoke(options);
            return builder.AddStore(sp => new PostgresFeedbackStore(dataSource(sp), options));
        }

        /// <summary>Keeps screenshots and recordings as bytea rows. Call <see cref="PostgresFileStore.EnsureSchemaAsync"/> at startup or migrate yourself.</summary>
        public static EarfulBuilder AddPostgresFileStore(
            this EarfulBuilder builder, Func<IServiceProvider, NpgsqlDataSource> dataSource, Action<PostgresFileStoreOptions>? configure = null)
        {
            ArgumentNullException.ThrowIfNull(builder);
            ArgumentNullException.ThrowIfNull(dataSource);
            var options = new PostgresFileStoreOptions();
            configure?.Invoke(options);
            return builder.AddFileStore(sp => new PostgresFileStore(dataSource(sp), options));
        }
    }
}
