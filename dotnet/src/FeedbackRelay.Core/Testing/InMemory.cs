using System.Collections.Concurrent;

namespace FeedbackRelay.Testing;

/// <summary>Reports in memory. For tests and local development: everything is lost on restart.</summary>
public sealed class MemoryFeedbackStore : ITriageStore
{
    /// <summary>Every report, by id.</summary>
    public ConcurrentDictionary<Guid, FeedbackReport> Reports { get; } = new();

    /// <inheritdoc />
    public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(report);
        Reports[report.Id] = report;
        return Task.CompletedTask;
    }

    /// <inheritdoc />
    public Task<IReadOnlyList<FeedbackReport>> ListAsync(string? status = null, int limit = 50, CancellationToken cancellationToken = default) =>
        Task.FromResult<IReadOnlyList<FeedbackReport>>(
            [.. Reports.Values.Where(r => status is null || r.Status == status).OrderByDescending(r => r.CreatedAt).Take(limit)]);

    /// <inheritdoc />
    public Task<FeedbackReport?> FindAsync(string idOrPrefix, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(idOrPrefix);
        var wanted = idOrPrefix.Replace("-", "", StringComparison.Ordinal).ToLowerInvariant();
        var matches = Reports.Values.Where(r => r.Id.ToString("N").StartsWith(wanted, StringComparison.Ordinal)).Take(2).ToList();
        return Task.FromResult(matches.Count == 1 ? matches[0] : null);
    }

    /// <inheritdoc />
    public Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default)
    {
        if (!Reports.TryGetValue(id, out var report))
            return Task.FromResult(false);
        Reports[id] = report with
        {
            Status = status,
            Resolution = resolution,
            ResolvedAt = status == FeedbackStatus.New ? null : DateTimeOffset.UtcNow,
        };
        return Task.FromResult(true);
    }

    /// <inheritdoc />
    public Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default)
    {
        var keys = new List<string>();
        var count = 0;
        foreach (var report in Reports.Values.Where(r => r.ReporterId == reporterId).ToList())
        {
            count++;
            keys.AddRange(report.Files.Select(f => f.Key));
            Reports[report.Id] = report with { ReporterId = null, ContactEmail = null, UserAgent = null, Files = [] };
        }

        return Task.FromResult(new AnonymizeResult(count, keys));
    }
}

/// <summary>Files in memory, under the same names as the real stores.</summary>
public sealed class MemoryFileStore : IFileStore
{
    /// <summary>Every file, by key.</summary>
    public ConcurrentDictionary<string, (string ContentType, byte[] Bytes)> Files { get; } = new(StringComparer.Ordinal);

    /// <inheritdoc />
    public Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(files);
        var stored = new List<StoredFile>(files.Count);
        for (var i = 0; i < files.Count; i++)
        {
            var key = $"{reportId:D}/{i + 1}.{files[i].Extension}";
            Files[key] = (files[i].ContentType, files[i].Bytes);
            stored.Add(new StoredFile(key, files[i].ContentType, files[i].Bytes.Length));
        }

        return Task.FromResult<IReadOnlyList<StoredFile>>(stored);
    }

    /// <inheritdoc />
    public Task<byte[]?> ReadAsync(string key, CancellationToken cancellationToken = default) =>
        Task.FromResult(Files.TryGetValue(key, out var file) ? file.Bytes : null);

    /// <inheritdoc />
    public Task DeleteAsync(IReadOnlyList<string> keys, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(keys);
        foreach (var key in keys)
            Files.TryRemove(key, out _);
        return Task.CompletedTask;
    }
}

/// <summary>Remembers every notification it is given.</summary>
public sealed class RecordingNotifier : INotifier
{
    /// <summary>What it was given, in order.</summary>
    public ConcurrentQueue<FeedbackNotification> Notifications { get; } = new();

    /// <inheritdoc />
    public string Name => "recording";

    /// <inheritdoc />
    public Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default)
    {
        Notifications.Enqueue(notification);
        return Task.CompletedTask;
    }
}

/// <summary>A file store that always fails (to test that reports survive it).</summary>
public sealed class FailingFileStore : IFileStore
{
    /// <inheritdoc />
    public Task<IReadOnlyList<StoredFile>> SaveAsync(Guid reportId, IReadOnlyList<AcceptedFile> files, CancellationToken cancellationToken = default) =>
        throw new InvalidOperationException("file storage is down");
}

/// <summary>A notifier that always fails (to test that requests survive it).</summary>
public sealed class FailingNotifier : INotifier
{
    /// <inheritdoc />
    public string Name => "failing";

    /// <inheritdoc />
    public Task NotifyAsync(FeedbackNotification notification, CancellationToken cancellationToken = default) =>
        throw new InvalidOperationException("chat is down");
}

/// <summary>The smallest valid headers of each accepted kind, padded to a size.</summary>
public static class SampleFiles
{
    /// <summary>A file of <paramref name="kind"/> that is <paramref name="size"/> bytes long.</summary>
    public static byte[] Create(FileKind kind, int size = 64)
    {
        byte[] head = kind switch
        {
            FileKind.Png => [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
            FileKind.Jpeg => [0xFF, 0xD8, 0xFF, 0xE0],
            FileKind.Gif => "GIF89a"u8.ToArray(),
            FileKind.Webp => [.. "RIFF"u8, 0, 0, 0, 0, .. "WEBPVP8 "u8],
            FileKind.Webm => [0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, .. "webm"u8],
            FileKind.Mp4 => [0, 0, 0, 0x20, .. "ftypisom"u8, 0, 0, 2, 0],
            _ => throw new ArgumentOutOfRangeException(nameof(kind)),
        };
        var bytes = new byte[Math.Max(size, head.Length)];
        head.CopyTo(bytes, 0);
        return bytes;
    }
}
