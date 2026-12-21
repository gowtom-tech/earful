using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;

namespace Earful.Sqlite;

internal static partial class SqliteSupport
{
    internal const string Epoch = "1970-01-01T00:00:00.000Z";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal static string ValidateIdentifier(string? name, string paramName)
    {
        if (string.IsNullOrEmpty(name) || !Identifier().IsMatch(name))
            throw new ArgumentException($"Not a plain table name: {name}", paramName);
        return name;
    }

    internal static async Task<SqliteConnection> OpenConnectionAsync(
        string connectionString, int busyTimeoutMs, CancellationToken cancellationToken)
    {
        var connection = new SqliteConnection(connectionString);
        try
        {
            await connection.OpenAsync(cancellationToken).ConfigureAwait(false);
            await ExecuteNonQueryAsync(
                connection,
                $"PRAGMA foreign_keys = ON; PRAGMA busy_timeout = {busyTimeoutMs};",
                cancellationToken).ConfigureAwait(false);
            return connection;
        }
        catch
        {
            await connection.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    internal static async Task EnsureSchemaAsync(
        string connectionString, int busyTimeoutMs, string schemaSql, CancellationToken cancellationToken)
    {
        await using var connection = await OpenConnectionAsync(connectionString, busyTimeoutMs, cancellationToken)
            .ConfigureAwait(false);
        await ExecuteNonQueryAsync(connection, "PRAGMA journal_mode = WAL;", cancellationToken).ConfigureAwait(false);
        await ExecuteNonQueryAsync(connection, schemaSql, cancellationToken).ConfigureAwait(false);
    }

    internal static async Task<int> ExecuteNonQueryAsync(
        SqliteConnection connection, string sql, CancellationToken cancellationToken)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        return await command.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
    }

    internal static Task ExecuteImmediateTransactionAsync(
        SqliteConnection connection, Func<CancellationToken, Task> action, CancellationToken cancellationToken) =>
        ExecuteImmediateTransactionAsync(
            connection,
            async ct =>
            {
                await action(ct).ConfigureAwait(false);
                return true;
            },
            cancellationToken);

    internal static async Task<T> ExecuteImmediateTransactionAsync<T>(
        SqliteConnection connection, Func<CancellationToken, Task<T>> action, CancellationToken cancellationToken)
    {
        await ExecuteNonQueryAsync(connection, "BEGIN IMMEDIATE", cancellationToken).ConfigureAwait(false);
        try
        {
            var result = await action(cancellationToken).ConfigureAwait(false);
            await ExecuteNonQueryAsync(connection, "COMMIT", cancellationToken).ConfigureAwait(false);
            return result;
        }
        catch
        {
            await RollbackQuietlyAsync(connection).ConfigureAwait(false);
            throw;
        }
    }

    private static async Task RollbackQuietlyAsync(SqliteConnection connection)
    {
        try
        {
            await ExecuteNonQueryAsync(connection, "ROLLBACK", CancellationToken.None).ConfigureAwait(false);
        }
        catch (SqliteException)
        {
            // SQLite may have already rolled back the transaction automatically on error.
        }
    }

    internal static string FormatTimestamp(DateTimeOffset value) =>
        value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    internal static DateTimeOffset ParseTimestamp(string value) =>
        DateTimeOffset.Parse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal);

    internal static string SerializeFiles(IReadOnlyList<StoredFile> files) =>
        JsonSerializer.Serialize(files, Json);

    internal static List<StoredFile> ParseFiles(string json) =>
        JsonSerializer.Deserialize<List<StoredFile>>(json, Json) ?? [];

    internal static object DbValue(string? value) => (object?)value ?? DBNull.Value;

    internal static object DbTimestamp(DateTimeOffset? value) =>
        value is { } dt ? FormatTimestamp(dt) : DBNull.Value;

    [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_]*$")]
    private static partial Regex Identifier();
}
