using Earful.Sqlite;
using Earful.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;

namespace Earful.Tests;

/// <summary>Files as BLOB rows in SQLite, matching the TypeScript and Java SQLite file stores.</summary>
public sealed class SqliteFileStoreTests : IAsyncLifetime
{
    private readonly SqliteTestDb _db = new();

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static AcceptedFile SampleFile(FileKind kind, int index) => new(index, kind, SampleFiles.Create(kind, 300));

    private async Task<SqliteFileStore> CreateStoreAsync(SqliteFileStoreOptions? options = null)
    {
        var store = new SqliteFileStore(_db.ConnectionString, options);
        await store.EnsureSchemaAsync(Ct);
        return store;
    }

    [Fact]
    public async Task Stores_files_under_server_names_and_reads_and_deletes_them()
    {
        var store = await CreateStoreAsync();
        var id = Guid.NewGuid();
        var stored = await store.SaveAsync(id, [SampleFile(FileKind.Png, 0), SampleFile(FileKind.Webm, 1)], Ct);

        Assert.Equal([new StoredFile($"{id}/1.png", "image/png", 300), new StoredFile($"{id}/2.webm", "video/webm", 300)], stored);
        Assert.Equal(SampleFiles.Create(FileKind.Png, 300), await store.ReadAsync($"{id}/1.png", Ct));
        Assert.Null(await store.ReadAsync($"{id}/3.png", Ct));

        await store.DeleteAsync([$"{id}/1.png", $"{Guid.NewGuid():D}/1.png"], Ct);
        Assert.Null(await store.ReadAsync($"{id}/1.png", Ct));
        Assert.NotNull(await store.ReadAsync($"{id}/2.webm", Ct));
        await store.DeleteAsync([], Ct);
        Assert.Empty(await store.SaveAsync(id, [], Ct));
    }

    [Fact]
    public async Task Deletes_more_than_500_keys_in_batches()
    {
        var store = await CreateStoreAsync();
        var id = Guid.NewGuid();
        var stored = await store.SaveAsync(id, [SampleFile(FileKind.Png, 0), SampleFile(FileKind.Png, 1)], Ct);

        var keys = Enumerable.Range(0, 540).Select(i => $"missing/{i}.png").ToList();
        keys.Insert(0, stored[0].Key);
        keys.Add(stored[1].Key);

        await store.DeleteAsync(keys, Ct);
        Assert.Null(await store.ReadAsync(stored[0].Key, Ct));
        Assert.Null(await store.ReadAsync(stored[1].Key, Ct));
    }

    [Fact]
    public async Task Keeps_the_shared_schema_columns_and_index()
    {
        var store = await CreateStoreAsync(new SqliteFileStoreOptions { TableName = "custom_files" });
        var id = Guid.NewGuid();
        await store.SaveAsync(id, [SampleFile(FileKind.Png, 0)], Ct);

        await using var connection = new SqliteConnection(_db.ConnectionString);
        await connection.OpenAsync(Ct);
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT key, report_id, content_type, size, bytes, created_at FROM custom_files";
        await using var reader = await command.ExecuteReaderAsync(Ct);
        Assert.True(await reader.ReadAsync(Ct));
        Assert.Equal($"{id}/1.png", reader.GetString(0));
        Assert.Equal(id.ToString("D"), reader.GetString(1));
        Assert.Equal("image/png", reader.GetString(2));
        Assert.Equal(300, reader.GetInt32(3));
        Assert.Equal(SampleFiles.Create(FileKind.Png, 300), (byte[])reader.GetValue(4));
        Assert.False(reader.IsDBNull(5));

        var indexName = await _db.ScalarAsync(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'custom_files_report_id_idx'",
            Ct);
        Assert.Equal("custom_files_report_id_idx", indexName);
    }

    [Fact]
    public async Task Creates_its_schema_idempotently_and_defaults_to_feedback_files()
    {
        var store = await CreateStoreAsync();
        await store.EnsureSchemaAsync(Ct);
        Assert.Contains("CREATE TABLE IF NOT EXISTS feedback_files", store.SchemaSql, StringComparison.Ordinal);
        Assert.Contains("CREATE INDEX IF NOT EXISTS feedback_files_report_id_idx ON feedback_files (report_id)", store.SchemaSql, StringComparison.Ordinal);
    }

    [Fact]
    public void Refuses_invalid_options()
    {
        Assert.ThrowsAny<ArgumentException>(() => new SqliteFileStore(""));
        Assert.Throws<ArgumentException>(() => new SqliteFileStore(_db.ConnectionString, new SqliteFileStoreOptions { TableName = "files; DROP TABLE x" }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new SqliteFileStore(_db.ConnectionString, new SqliteFileStoreOptions { BusyTimeoutMs = -1 }));
    }

    [Fact]
    public async Task Registers_as_the_file_store()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddEarful().AddStore(_ => new MemoryFeedbackStore()).AddSqliteFileStore(_db.ConnectionString, o => o.TableName = "di_files");
        await using var provider = services.BuildServiceProvider();
        Assert.IsType<SqliteFileStore>(provider.GetRequiredService<IFileStore>());
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public ValueTask DisposeAsync() => _db.DisposeAsync();
}
