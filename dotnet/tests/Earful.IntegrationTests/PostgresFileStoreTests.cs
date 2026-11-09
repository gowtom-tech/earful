using Earful.PostgreSql;
using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;

namespace Earful.IntegrationTests;

/// <summary>
/// Files as bytea rows, as packages/postgres's PostgresFileStore keeps them: the same table, so either
/// language can read what the other stored.
/// </summary>
public sealed class PostgresFileStoreTests : IAsyncLifetime
{
    private readonly NpgsqlDataSource _dataSource = NpgsqlDataSource.Create(Services.Postgres);
    private readonly string _table = Services.Unique("files_");

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static AcceptedFile File(FileKind kind, int index) => new(index, kind, SampleFiles.Create(kind, 300));

    private async Task<PostgresFileStore> CreateStoreAsync()
    {
        var store = new PostgresFileStore(_dataSource, new PostgresFileStoreOptions { TableName = _table });
        await store.EnsureSchemaAsync(Ct);
        return store;
    }

    [Fact]
    public async Task Stores_files_under_server_names_and_reads_and_deletes_them()
    {
        var store = await CreateStoreAsync();
        var id = Guid.NewGuid();
        var stored = await store.SaveAsync(id, [File(FileKind.Png, 0), File(FileKind.Webm, 1)], Ct);

        Assert.Equal([new StoredFile($"{id}/1.png", "image/png", 300), new StoredFile($"{id}/2.webm", "video/webm", 300)], stored);
        Assert.Equal(SampleFiles.Create(FileKind.Png, 300), await store.ReadAsync($"{id}/1.png", Ct));
        Assert.Null(await store.ReadAsync($"{id}/3.png", Ct));

        await store.DeleteAsync([$"{id}/1.png", $"{Guid.NewGuid():D}/1.png"], Ct);
        Assert.Null(await store.ReadAsync($"{id}/1.png", Ct));
        Assert.NotNull(await store.ReadAsync($"{id}/2.webm", Ct));
        await store.DeleteAsync([], Ct);
    }

    [Fact]
    public async Task Keeps_the_table_the_typescript_store_uses()
    {
        var store = await CreateStoreAsync();
        var id = Guid.NewGuid();
        await store.SaveAsync(id, [File(FileKind.Png, 0)], Ct);

        await using var command = _dataSource.CreateCommand($"SELECT key, report_id, content_type, size, bytes, created_at FROM {_table}");
        await using var reader = await command.ExecuteReaderAsync(Ct);
        Assert.True(await reader.ReadAsync(Ct));
        Assert.Equal($"{id}/1.png", reader.GetString(0));
        Assert.Equal(id, reader.GetGuid(1));
        Assert.Equal("image/png", reader.GetString(2));
        Assert.Equal(300, reader.GetInt32(3));
        Assert.Equal(SampleFiles.Create(FileKind.Png, 300), (byte[])reader.GetValue(4));
        Assert.False(reader.IsDBNull(5));
    }

    [Fact]
    public async Task Creates_its_schema_idempotently_and_defaults_to_feedback_files()
    {
        var store = await CreateStoreAsync();
        await store.EnsureSchemaAsync(Ct);
        Assert.Contains("CREATE TABLE IF NOT EXISTS feedback_files", new PostgresFileStore(_dataSource).SchemaSql, StringComparison.Ordinal);
    }

    [Fact]
    public void Refuses_a_table_name_that_is_not_a_plain_identifier() =>
        Assert.Throws<ArgumentException>(() => new PostgresFileStore(_dataSource, new PostgresFileStoreOptions { TableName = "files; DROP TABLE x" }));

    [Fact]
    public async Task Registers_as_the_file_store()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddEarful().AddStore(_ => new MemoryFeedbackStore()).AddPostgresFileStore(_ => _dataSource, o => o.TableName = _table);
        await using var provider = services.BuildServiceProvider();
        Assert.IsType<PostgresFileStore>(provider.GetRequiredService<IFileStore>());
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync()
    {
        await using (var drop = _dataSource.CreateCommand($"DROP TABLE IF EXISTS {_table}"))
            await drop.ExecuteNonQueryAsync();
        await _dataSource.DisposeAsync();
    }
}
