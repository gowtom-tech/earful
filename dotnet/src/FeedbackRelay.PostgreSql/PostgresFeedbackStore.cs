using System.Text.Json;
using System.Text.RegularExpressions;
using FeedbackRelay;
using FeedbackRelay.PostgreSql;
using Npgsql;
using NpgsqlTypes;

namespace FeedbackRelay.PostgreSql
{
    /// <summary>Settings of <see cref="PostgresFeedbackStore"/>.</summary>
    public sealed class PostgresFeedbackStoreOptions
    {
        /// <summary>The table, optionally schema-qualified. Default "feedback_reports", shared with the TypeScript adapter.</summary>
        public string TableName { get; set; } = "feedback_reports";
    }

    /// <summary>
    /// Reports in one table, the same schema the TypeScript adapter uses, so both languages can share
    /// it. Call <see cref="EnsureSchemaAsync"/> at startup (or run the SQL it issues in your own migrations).
    /// </summary>
    public sealed partial class PostgresFeedbackStore : ITriageStore
    {
        private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
        private readonly NpgsqlDataSource _dataSource;
        private readonly string _table;
        private readonly string _indexName;

        /// <summary>Creates the store over <paramref name="dataSource"/>.</summary>
        public PostgresFeedbackStore(NpgsqlDataSource dataSource, PostgresFeedbackStoreOptions? options = null)
        {
            _dataSource = dataSource ?? throw new ArgumentNullException(nameof(dataSource));
            var table = (options ?? new PostgresFeedbackStoreOptions()).TableName;
            if (!Identifier().IsMatch(table))
                throw new ArgumentException($"Not a plain table name: {table}", nameof(options));
            _table = table;
            _indexName = table.Replace('.', '_') + "_status_created_idx";
        }

        /// <summary>The DDL <see cref="EnsureSchemaAsync"/> runs; idempotent.</summary>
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
            """;

        /// <summary>Creates the table and index if missing.</summary>
        public async Task EnsureSchemaAsync(CancellationToken cancellationToken = default)
        {
            await using var command = _dataSource.CreateCommand(SchemaSql);
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
        }

        /// <inheritdoc />
        public async Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(report);
            await using var command = _dataSource.CreateCommand($"""
                INSERT INTO {_table} (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
                """);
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
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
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
                throw new ArgumentOutOfRangeException(nameof(status), status, "new | addressed | dismissed");
            await using var command = _dataSource.CreateCommand(
                $"UPDATE {_table} SET status = $2, resolution = $3, resolved_at = CASE WHEN $2 = 'new' THEN NULL ELSE now() END WHERE id = $1");
            command.Parameters.Add(new NpgsqlParameter { Value = id });
            command.Parameters.Add(new NpgsqlParameter { Value = status });
            command.Parameters.Add(Text(resolution));
            return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false) == 1;
        }

        /// <inheritdoc />
        public async Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(reporterId);
            // The CTE reads the file lists before the update clears them.
            await using var command = _dataSource.CreateCommand($"""
                WITH old AS (SELECT id, files FROM {_table} WHERE reporter_id = $1 FOR UPDATE)
                UPDATE {_table} AS t
                SET reporter_id = NULL, contact_email = NULL, user_agent = NULL, files = '[]'::jsonb
                FROM old WHERE t.id = old.id
                RETURNING old.files::text
                """);
            command.Parameters.Add(new NpgsqlParameter { Value = reporterId });
            var keys = new List<string>();
            var count = 0;
            await using var reader = await command.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                count++;
                keys.AddRange(ParseFiles(reader.GetString(0)).Select(f => f.Key));
            }

            return new AnonymizeResult(count, keys);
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
        private static partial Regex Identifier();
    }
}

namespace Microsoft.Extensions.DependencyInjection
{
    /// <summary>Registers the PostgreSQL store.</summary>
    public static class PostgresFeedbackRelayBuilderExtensions
    {
        /// <summary>Stores reports in PostgreSQL. Call <see cref="PostgresFeedbackStore.EnsureSchemaAsync"/> at startup or migrate yourself.</summary>
        public static FeedbackRelayBuilder AddPostgresFeedbackStore(
            this FeedbackRelayBuilder builder, Func<IServiceProvider, NpgsqlDataSource> dataSource, Action<PostgresFeedbackStoreOptions>? configure = null)
        {
            ArgumentNullException.ThrowIfNull(builder);
            ArgumentNullException.ThrowIfNull(dataSource);
            var options = new PostgresFeedbackStoreOptions();
            configure?.Invoke(options);
            return builder.AddStore(sp => new PostgresFeedbackStore(dataSource(sp), options));
        }
    }
}
