using Npgsql;
using NpgsqlTypes;

namespace Earful.PostgreSql;

/// <summary>Where <see cref="PostgresFileStore"/> keeps files.</summary>
public sealed class PostgresFileStoreOptions
{
    /// <summary>The table, optionally schema-qualified. Defaults to <c>feedback_files</c>.</summary>
    public string TableName { get; set; } = "feedback_files";
}

/// <summary>
/// Files as bytea rows, for apps with no object storage. Fine for the contract's limits (under 10 MiB a report);
/// for heavy use prefer Azure Blob. Same table as the TypeScript PostgresFileStore.
/// </summary>
public sealed class PostgresFileStore : IFileStore
{
    private readonly NpgsqlDataSource _dataSource;
    private readonly string _table;

    /// <summary>Creates the store over <paramref name="dataSource"/>.</summary>
    /// <exception cref="ArgumentException">When the table name is not a plain identifier.</exception>
    public PostgresFileStore(NpgsqlDataSource dataSource, PostgresFileStoreOptions? options = null)
    {
        _dataSource = dataSource ?? throw new ArgumentNullException(nameof(dataSource));
        var table = (options ?? new PostgresFileStoreOptions()).TableName;
        if (table is null || !PostgresFeedbackStore.Identifier().IsMatch(table))
            throw new ArgumentException($"Not a plain table name: {table}", nameof(options));
        _table = table;
    }

    /// <summary>The DDL <see cref="EnsureSchemaAsync"/> runs, for your own migrations.</summary>
    public string SchemaSql => $"""
        CREATE TABLE IF NOT EXISTS {_table} (
          key text PRIMARY KEY,
          report_id uuid NOT NULL,
          content_type text NOT NULL,
          size integer NOT NULL,
          bytes bytea NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        """;

    /// <summary>Creates the table when it does not exist.</summary>
    public async Task EnsureSchemaAsync(CancellationToken cancellationToken = default)
    {
        await using var command = _dataSource.CreateCommand(SchemaSql);
        await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(files);
        var stored = new List<StoredFile>(files.Count);
        for (var i = 0; i < files.Count; i++)
        {
            var file = files[i];
            var key = $"{reportId}/{i + 1}.{file.Extension}";
            await using var command = _dataSource.CreateCommand(
                $"INSERT INTO {_table} (key, report_id, content_type, size, bytes) VALUES ($1, $2, $3, $4, $5)");
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Text, Value = key });
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Uuid, Value = reportId });
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Text, Value = file.ContentType });
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Integer, Value = file.Bytes.Length });
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Bytea, Value = file.Bytes });
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            stored.Add(new StoredFile(key, file.ContentType, file.Bytes.Length));
        }
        return stored;
    }

    /// <inheritdoc />
    public async Task<byte[]?> ReadAsync(string key, CancellationToken cancellationToken = default)
    {
        await using var command = _dataSource.CreateCommand($"SELECT bytes FROM {_table} WHERE key = $1");
        command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Text, Value = key });
        return await command.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false) as byte[];
    }

    /// <inheritdoc />
    public async Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(keys);
        if (keys.Count == 0)
            return;
        await using var command = _dataSource.CreateCommand($"DELETE FROM {_table} WHERE key = ANY($1)");
        command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Text, Value = keys.ToArray() });
        await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }
}
