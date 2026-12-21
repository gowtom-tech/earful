using Microsoft.Data.Sqlite;

namespace Earful.Sqlite;

/// <summary>Where <see cref="SqliteFileStore"/> keeps files.</summary>
public sealed class SqliteFileStoreOptions
{
    /// <summary>The table name. Defaults to <c>feedback_files</c>.</summary>
    public string TableName { get; set; } = "feedback_files";

    /// <summary>SQLite busy timeout in milliseconds. Default 5000.</summary>
    public int BusyTimeoutMs { get; set; } = 5000;
}

/// <summary>
/// Files as BLOB rows in SQLite, for apps with no object storage. Fine for the contract's limits
/// (under 10 MiB a report); for heavy use prefer object storage. Same table as the TypeScript and
/// Java SQLite file stores.
/// </summary>
public sealed class SqliteFileStore : IFileStore
{
    private const int DeleteBatchSize = 500;

    private readonly string _connectionString;
    private readonly string _table;
    private readonly string _indexName;
    private readonly int _busyTimeoutMs;

    /// <summary>Creates the store for <paramref name="connectionString"/>.</summary>
    /// <exception cref="ArgumentException">When the connection string is empty or the table name is not a plain identifier.</exception>
    /// <exception cref="ArgumentOutOfRangeException">When <see cref="SqliteFileStoreOptions.BusyTimeoutMs"/> is negative.</exception>
    public SqliteFileStore(string connectionString, SqliteFileStoreOptions? options = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        var opts = options ?? new SqliteFileStoreOptions();
        ArgumentOutOfRangeException.ThrowIfNegative(opts.BusyTimeoutMs);
        var table = SqliteSupport.ValidateIdentifier(opts.TableName, nameof(options));

        _connectionString = connectionString;
        _table = table;
        _indexName = table + "_report_id_idx";
        _busyTimeoutMs = opts.BusyTimeoutMs;
    }

    /// <summary>The DDL <see cref="EnsureSchemaAsync"/> runs, for your own migrations.</summary>
    public string SchemaSql => $"""
        CREATE TABLE IF NOT EXISTS {_table} (
          key TEXT PRIMARY KEY,
          report_id TEXT NOT NULL,
          content_type TEXT NOT NULL,
          size INTEGER NOT NULL,
          bytes BLOB NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE INDEX IF NOT EXISTS {_indexName} ON {_table} (report_id);
        """;

    /// <summary>Enables WAL mode and creates the table and index when missing.</summary>
    public Task EnsureSchemaAsync(CancellationToken cancellationToken = default) =>
        SqliteSupport.EnsureSchemaAsync(_connectionString, _busyTimeoutMs, SchemaSql, cancellationToken);

    /// <inheritdoc />
    public async Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(files);
        if (files.Count == 0)
            return [];

        var stored = new List<StoredFile>(files.Count);
        await using var connection = await SqliteSupport.OpenConnectionAsync(_connectionString, _busyTimeoutMs, cancellationToken)
            .ConfigureAwait(false);
        await SqliteSupport.ExecuteImmediateTransactionAsync(
            connection,
            ct => InsertFilesAsync(connection, reportId, files, stored, ct),
            cancellationToken).ConfigureAwait(false);
        return stored;
    }

    private async Task InsertFilesAsync(
        SqliteConnection connection,
        Guid reportId,
        IReadOnlyList<AcceptedFile> files,
        List<StoredFile> stored,
        CancellationToken cancellationToken)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = $"""
            INSERT INTO {_table} (key, report_id, content_type, size, bytes)
            VALUES ($key, $report_id, $content_type, $size, $bytes)
            """;
        var keyParam = command.Parameters.Add("$key", SqliteType.Text);
        command.Parameters.AddWithValue("$report_id", reportId.ToString("D"));
        var contentTypeParam = command.Parameters.Add("$content_type", SqliteType.Text);
        var sizeParam = command.Parameters.Add("$size", SqliteType.Integer);
        var bytesParam = command.Parameters.Add("$bytes", SqliteType.Blob);

        for (var i = 0; i < files.Count; i++)
        {
            var file = files[i];
            var key = $"{reportId:D}/{i + 1}.{file.Extension}";
            keyParam.Value = key;
            contentTypeParam.Value = file.ContentType;
            sizeParam.Value = file.Bytes.Length;
            bytesParam.Value = file.Bytes;
            await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            stored.Add(new StoredFile(key, file.ContentType, file.Bytes.Length));
        }
    }

    /// <inheritdoc />
    public async Task<byte[]?> ReadAsync(string key, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(key);
        await using var connection = await SqliteSupport.OpenConnectionAsync(_connectionString, _busyTimeoutMs, cancellationToken)
            .ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = $"SELECT bytes FROM {_table} WHERE key = $key";
        command.Parameters.AddWithValue("$key", key);
        return await command.ExecuteScalarAsync(cancellationToken).ConfigureAwait(false) as byte[];
    }

    /// <inheritdoc />
    public async Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(keys);
        if (keys.Count == 0)
            return;

        await using var connection = await SqliteSupport.OpenConnectionAsync(_connectionString, _busyTimeoutMs, cancellationToken)
            .ConfigureAwait(false);
        await SqliteSupport.ExecuteImmediateTransactionAsync(
            connection,
            async ct =>
            {
                foreach (var batch in keys.Chunk(DeleteBatchSize))
                    await DeleteBatchAsync(connection, batch, ct).ConfigureAwait(false);
            },
            cancellationToken).ConfigureAwait(false);
    }

    private async Task DeleteBatchAsync(SqliteConnection connection, string[] batch, CancellationToken cancellationToken)
    {
        await using var command = connection.CreateCommand();
        var placeholders = new string[batch.Length];
        for (var i = 0; i < batch.Length; i++)
        {
            var name = $"$k{i}";
            placeholders[i] = name;
            command.Parameters.AddWithValue(name, batch[i]);
        }

        command.CommandText = $"DELETE FROM {_table} WHERE key IN ({string.Join(", ", placeholders)})";
        await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }
}
