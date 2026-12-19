using Earful.Sqlite;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the SQLite stores.</summary>
public static class SqliteEarfulBuilderExtensions
{
    /// <summary>Stores reports in SQLite. Call <see cref="SqliteFeedbackStore.EnsureSchemaAsync"/> at startup or migrate yourself.</summary>
    public static EarfulBuilder AddSqliteFeedbackStore(
        this EarfulBuilder builder, string connectionString, Action<SqliteFeedbackStoreOptions>? configure = null)
    {
        var options = Configure(builder, connectionString, configure);
        return builder.AddStore(_ => new SqliteFeedbackStore(connectionString, options));
    }

    /// <summary>Keeps screenshots and recordings as BLOB rows in SQLite. Call <see cref="SqliteFileStore.EnsureSchemaAsync"/> at startup or migrate yourself.</summary>
    public static EarfulBuilder AddSqliteFileStore(
        this EarfulBuilder builder, string connectionString, Action<SqliteFileStoreOptions>? configure = null)
    {
        var options = Configure(builder, connectionString, configure);
        return builder.AddFileStore(_ => new SqliteFileStore(connectionString, options));
    }

    private static TOptions Configure<TOptions>(
        EarfulBuilder builder, string connectionString, Action<TOptions>? configure)
        where TOptions : new()
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        var options = new TOptions();
        configure?.Invoke(options);
        return options;
    }
}
