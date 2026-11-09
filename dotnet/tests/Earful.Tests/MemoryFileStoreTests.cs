using Earful.Testing;

namespace Earful.Tests;

/// <summary>The FileStore conformance cases (packages/test-support/src/conformance.ts) for the in-memory store.</summary>
public class MemoryFileStoreTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task Deletes_keys_that_were_never_stored_without_an_error()
    {
        // The service cleans up after a failed save by the keys the contract fixes, stored or not.
        var store = new MemoryFileStore();
        var kept = await store.SaveAsync(Guid.NewGuid(), [new AcceptedFile(0, FileKind.Png, SampleFiles.Create(FileKind.Png, 100))], Ct);

        await store.DeleteAsync([$"{Guid.NewGuid():D}/1.png", $"{Guid.NewGuid():D}/2.webm"], Ct);

        Assert.Equal([kept[0].Key], store.Files.Keys);
    }
}
