using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using Earful.S3;
using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace Earful.IntegrationTests;

/// <summary>Files in an S3-compatible bucket, as packages/s3/test/s3.integration.test.ts checks them in TypeScript.</summary>
public sealed class S3FileStoreTests : IAsyncLifetime
{
    private readonly AmazonS3Client _s3 = new(
        new BasicAWSCredentials("test", "test"),
        new AmazonS3Config
        {
            ServiceURL = Services.S3,
            ForcePathStyle = true,
            AuthenticationRegion = "us-east-1",
            RequestChecksumCalculation = RequestChecksumCalculation.WHEN_REQUIRED,
            ResponseChecksumValidation = ResponseChecksumValidation.WHEN_REQUIRED,
        });

    private readonly string _bucket = Services.Unique("earful-test-").Replace('_', '-').ToLowerInvariant();

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static AcceptedFile File(FileKind kind, int index) => new(index, kind, SampleFiles.Create(kind, 300));

    private S3FileStore Store(string prefix = "") =>
        new(_s3, new S3FileStoreOptions { Bucket = _bucket, Prefix = prefix, ServerSideEncryption = null });

    [Fact]
    public async Task Stores_files_under_server_names_and_reads_and_deletes_them()
    {
        var store = Store();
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
    public async Task Applies_the_prefix_and_stores_the_content_type_as_a_download()
    {
        var stored = await Store("feedback/").SaveAsync(Guid.Parse("00000000-0000-4000-8000-000000000001"), [File(FileKind.Png, 0)], Ct);

        var key = "feedback/00000000-0000-4000-8000-000000000001/1.png";
        Assert.Equal(key, Assert.Single(stored).Key);
        var head = await _s3.GetObjectMetadataAsync(_bucket, key, Ct);
        Assert.Equal("image/png", head.Headers.ContentType);
        Assert.Equal("attachment", head.Headers.ContentDisposition);
    }

    [Fact]
    public async Task Deletes_more_keys_than_one_request_takes()
    {
        var store = Store();
        var id = Guid.NewGuid();
        await store.SaveAsync(id, [File(FileKind.Png, 0)], Ct);

        await store.DeleteAsync([.. Enumerable.Range(2, 1500).Select(n => $"{id}/{n}.png"), $"{id}/1.png"], Ct);

        Assert.Null(await store.ReadAsync($"{id}/1.png", Ct));
    }

    [Fact]
    public void Encrypts_with_sse_s3_by_default() =>
        Assert.Equal("AES256", new S3FileStoreOptions { Bucket = "b" }.ServerSideEncryption);

    [Fact]
    public void Needs_a_bucket() =>
        Assert.Throws<ArgumentException>(() => new S3FileStore(_s3, new S3FileStoreOptions()));

    [Fact]
    public async Task Registers_as_the_file_store()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddEarful().AddStore(_ => new MemoryFeedbackStore()).AddS3FileStore(_ => _s3, o => o.Bucket = _bucket);
        await using var provider = services.BuildServiceProvider();
        Assert.IsType<S3FileStore>(provider.GetRequiredService<IFileStore>());
    }

    public async ValueTask InitializeAsync() => await _s3.PutBucketAsync(_bucket);

    public ValueTask DisposeAsync()
    {
        _s3.Dispose();
        return ValueTask.CompletedTask;
    }
}
