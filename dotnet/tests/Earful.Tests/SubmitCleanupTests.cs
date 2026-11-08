using Earful.Testing;
using Microsoft.Extensions.Logging;

namespace Earful.Tests;

/// <summary>
/// A failed submit leaves none of its files behind (the same behaviour as packages/core service.ts):
/// the service deletes them by the keys the contract fixes, {reportId}/{n}.{ext}, best effort.
/// </summary>
public class SubmitCleanupTests
{
    private readonly MemoryFeedbackStore _store = new();
    private readonly MemoryFileStore _files = new();
    private readonly RecordingNotifier _notifier = new();

    private FeedbackService Service(IFeedbackStore store, IFileStore files) =>
        new(store, [_notifier], InlineDispatcher.Instance, new FeedbackServiceOptions(), files);

    private static RawSubmission ThreePictures() => new()
    {
        Message = "three pictures",
        Files = [SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Jpeg), SampleFiles.Create(FileKind.Gif)],
    };

    [Fact]
    public async Task A_file_store_failing_partway_leaves_no_files_and_the_report_is_kept()
    {
        var result = await Service(_store, new FailsOnFile(_files, failOn: 2)).SubmitAsync(ThreePictures(), cancellationToken: TestContext.Current.CancellationToken);

        var id = Assert.IsType<SubmitResult.Accepted>(result).Id;
        Assert.Empty(_files.Files); // 1.png was written, then deleted
        Assert.Empty(_store.Reports[id].Files);
        Assert.Equal("3 could not be stored; shown here only", Assert.Single(_notifier.Notifications).FilesNote);
    }

    [Fact]
    public async Task A_failing_report_store_leaves_no_files_and_the_error_is_the_store_s()
    {
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            Service(new ThrowingStore(), _files).SubmitAsync(ThreePictures(), cancellationToken: TestContext.Current.CancellationToken));

        Assert.Equal("database down", error.Message);
        Assert.Empty(_files.Files);
        Assert.Empty(_notifier.Notifications);
    }

    [Fact]
    public async Task Cleanup_is_best_effort_and_never_replaces_the_original_error()
    {
        var files = new DeleteThrows(_files);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            Service(new ThrowingStore(), files).SubmitAsync(ThreePictures(), cancellationToken: TestContext.Current.CancellationToken));

        Assert.Equal("database down", error.Message);
        Assert.Equal(1, files.DeleteCalls);
    }

    [Fact]
    public async Task Deletes_exactly_the_contract_keys()
    {
        var files = new DeleteThrows(_files);
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            Service(new ThrowingStore(), files).SubmitAsync(ThreePictures(), cancellationToken: TestContext.Current.CancellationToken));

        var keys = Assert.Single(files.DeletedKeys);
        Assert.Equal(3, keys.Count);
        Assert.Matches("^[0-9a-f-]{36}/1\\.png$", keys[0]);
        Assert.EndsWith("/2.jpg", keys[1], StringComparison.Ordinal);
        Assert.EndsWith("/3.gif", keys[2], StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_file_store_that_cannot_delete_does_not_fail_the_submit()
    {
        // NoDelete keeps IFileStore's default DeleteAsync, which throws NotSupportedException.
        var result = await Service(_store, new NoDelete(new FailsOnFile(_files, failOn: 2))).SubmitAsync(ThreePictures(), cancellationToken: TestContext.Current.CancellationToken);

        Assert.IsType<SubmitResult.Accepted>(result);
        Assert.Single(_files.Files); // nothing could remove 1.png
    }

    [Fact]
    public async Task A_successful_submit_deletes_nothing()
    {
        var files = new DeleteThrows(_files);
        await Service(_store, files).SubmitAsync(ThreePictures(), cancellationToken: TestContext.Current.CancellationToken);

        Assert.Equal(0, files.DeleteCalls);
        Assert.Equal(3, _files.Files.Count);
    }

    /// <summary>Writes files one by one into <paramref name="inner"/> and throws on the <paramref name="failOn"/>-th.</summary>
    private sealed class FailsOnFile(MemoryFileStore inner, int failOn) : IFileStore
    {
        public async Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default)
        {
            var stored = new List<StoredFile>();
            for (var i = 0; i < files.Count; i++)
            {
                if (i + 1 == failOn)
                    throw new IOException("disk full");
                stored.AddRange(await inner.SaveAsync(reportId, [files[i] with { Index = i }], cancellationToken));
                var key = $"{reportId:D}/1.{files[i].Extension}";
                if (i > 0 && inner.Files.TryRemove(key, out var moved))
                    inner.Files[$"{reportId:D}/{i + 1}.{files[i].Extension}"] = moved;
            }

            return stored;
        }

        public Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default) => inner.DeleteAsync(keys, cancellationToken);
    }

    /// <summary>Saves through <paramref name="inner"/>; DeleteAsync records its keys, then throws.</summary>
    private sealed class DeleteThrows(MemoryFileStore inner) : IFileStore
    {
        public int DeleteCalls { get; private set; }

        public List<IReadOnlyList<string>> DeletedKeys { get; } = [];

        public Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default) =>
            inner.SaveAsync(reportId, files, cancellationToken);

        public Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default)
        {
            DeleteCalls++;
            DeletedKeys.Add(keys);
            throw new IOException("storage unreachable");
        }
    }

    /// <summary>A store with only SaveAsync: DeleteAsync is IFileStore's default, which throws NotSupportedException.</summary>
    private sealed class NoDelete(IFileStore inner) : IFileStore
    {
        public Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default) =>
            inner.SaveAsync(reportId, files, cancellationToken);
    }

    private sealed class ThrowingStore : IFeedbackStore
    {
        public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException("database down");
    }
}
