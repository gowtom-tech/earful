using Azure.Storage.Blobs;
using Earful.AzureBlob;

namespace Earful.IntegrationTests;

public sealed class AzureBlobFileStoreTests : IAsyncLifetime
{
    private readonly BlobContainerClient _container = new(Services.AzureBlob, Services.Unique("feedback-test-"));

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static AcceptedFile File(FileKind kind, int index)
    {
        var bytes = Earful.Testing.SampleFiles.Create(kind, 300);
        return new AcceptedFile(index, kind, bytes);
    }

    [Fact]
    public async Task Stores_files_privately_under_server_names_and_reads_and_deletes_them()
    {
        var store = new AzureBlobFileStore(_container);
        var id = Guid.NewGuid();
        var stored = await store.SaveAsync(id, [File(FileKind.Png, 0), File(FileKind.Webm, 1)], Ct);

        Assert.Equal([new StoredFile($"{id}/1.png", "image/png", 300), new StoredFile($"{id}/2.webm", "video/webm", 300)], stored);
        var properties = await _container.GetPropertiesAsync(cancellationToken: Ct);
        Assert.Equal(Azure.Storage.Blobs.Models.PublicAccessType.None, properties.Value.PublicAccess);
        var blob = await _container.GetBlobClient($"{id}/2.webm").GetPropertiesAsync(cancellationToken: Ct);
        Assert.Equal("video/webm", blob.Value.ContentType);
        Assert.Equal("attachment", blob.Value.ContentDisposition);
        Assert.Equal(Earful.Testing.SampleFiles.Create(FileKind.Png, 300), await store.ReadAsync($"{id}/1.png", Ct));

        await store.DeleteAsync([$"{id}/1.png"], Ct);
        Assert.Null(await store.ReadAsync($"{id}/1.png", Ct));
        Assert.NotNull(await store.ReadAsync($"{id}/2.webm", Ct));
    }

    [Fact]
    public async Task Deletes_keys_that_were_never_stored_without_an_error_even_before_the_container_exists()
    {
        // The service cleans up after a failed save by the keys the contract fixes, stored or not, and
        // the container is only created by the first save: a first submit that fails must not throw here.
        var store = new AzureBlobFileStore(_container);
        Assert.False(await _container.ExistsAsync(Ct));

        await store.DeleteAsync([$"{Guid.NewGuid():D}/1.png", $"{Guid.NewGuid():D}/2.webm"], Ct);

        Assert.False(await _container.ExistsAsync(Ct));
    }

    [Fact]
    public async Task Deletes_keys_that_were_never_stored_without_an_error()
    {
        var store = new AzureBlobFileStore(_container);
        var id = Guid.NewGuid();
        await store.SaveAsync(id, [File(FileKind.Png, 0)], Ct);

        await store.DeleteAsync([$"{Guid.NewGuid():D}/1.png", $"{id}/2.webm"], Ct);

        Assert.NotNull(await store.ReadAsync($"{id}/1.png", Ct));
    }

    public ValueTask InitializeAsync() => ValueTask.CompletedTask;

    public async ValueTask DisposeAsync() => await _container.DeleteIfExistsAsync();
}
