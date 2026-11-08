using System.Collections.Concurrent;

namespace Earful.Testing;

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

#pragma warning disable EARFUL001 // because: a test double for the experimental scanner hook
/// <summary>A scanner that gives every file the same verdict, or throws when given an exception.</summary>
public sealed class FixedScanner : IFileScanner
{
    private readonly ScanVerdict? _verdict;
    private readonly Exception? _exception;

    /// <summary>Answers <paramref name="verdict"/> for every file.</summary>
    public FixedScanner(ScanVerdict verdict) => _verdict = verdict;

    /// <summary>Throws <paramref name="exception"/> for every file.</summary>
    public FixedScanner(Exception exception) => _exception = exception;

    /// <summary>Every file scanned, in order.</summary>
    public ConcurrentQueue<AcceptedFile> Scanned { get; } = new();

    /// <inheritdoc />
    public string Name => "fixed";

    /// <inheritdoc />
    public Task<ScanVerdict> ScanAsync(AcceptedFile file, CancellationToken cancellationToken = default)
    {
        Scanned.Enqueue(file);
        return _exception is null ? Task.FromResult(_verdict!) : Task.FromException<ScanVerdict>(_exception);
    }
}
#pragma warning restore EARFUL001

/// <summary>
/// Structurally valid files of each accepted kind, padded inside their pixel data to an exact size;
/// the same bytes as sampleFile() in @earful/core/testing.
/// </summary>
public static class SampleFiles
{
    /// <summary>Sizes below which <see cref="Create"/> cannot build a structurally valid file of that kind.</summary>
    public static int MinimumSize(FileKind kind) => kind switch
    {
        FileKind.Png => 57,
        FileKind.Jpeg => 45,
        FileKind.Gif => 26,
        FileKind.Webp => 30,
        FileKind.Webm => 33,
        FileKind.Mp4 => 36,
        _ => throw new ArgumentOutOfRangeException(nameof(kind)),
    };

    /// <summary>
    /// A structurally valid file of <paramref name="kind"/>, exactly <paramref name="size"/> bytes long,
    /// with nothing the sanitizer would change: a 1x1 picture (or an empty video). Not decodable.
    /// </summary>
    public static byte[] Create(FileKind kind, int size = 64)
    {
        var min = MinimumSize(kind);
        if (size < min || (kind == FileKind.Gif && size == min + 1))
            throw new ArgumentOutOfRangeException(nameof(size), size, $"a {kind} sample needs at least {min} bytes");
        if (kind == FileKind.Webp && size % 2 == 1)
            throw new ArgumentOutOfRangeException(nameof(size), size, "a WebP (RIFF) file always has an even length");
        var b = new byte[size];
        void Ascii(string text, int at) => System.Text.Encoding.ASCII.GetBytes(text).CopyTo(b, at);
        void Set(int at, params byte[] values) => values.CopyTo(b, at);
        void Fill(int from, int to)
        {
            for (var i = from; i < to; i++)
                b[i] = (byte)(i % 251);
        }

        void Be32(int at, int value) => System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(b.AsSpan(at), value);
        void Le32(int at, int value) => System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(b.AsSpan(at), value);
        switch (kind)
        {
            case FileKind.Png:
                Set(0, 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13);
                Ascii("IHDR", 12);
                Set(16, 0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0);
                Be32(33, size - 57);
                Ascii("IDAT", 37);
                Fill(41, size - 16);
                Ascii("IEND", size - 8);
                break;
            case FileKind.Jpeg:
                Set(0, 0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);
                Set(20, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00);
                Set(33, 0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00);
                Fill(43, size - 2);
                Set(size - 2, 0xFF, 0xD9);
                break;
            case FileKind.Gif:
                {
                    Ascii("GIF89a", 0);
                    Set(6, 1, 0, 1, 0, 0, 0, 0, 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2);
                    var at = 24;
                    var left = size - 26;
                    while (left > 0)
                    {
                        var block = left == 257 ? 255 : Math.Min(left, 256);
                        b[at] = (byte)(block - 1);
                        Fill(at + 1, at + block);
                        at += block;
                        left -= block;
                    }

                    b[size - 1] = 0x3B;
                    break;
                }

            case FileKind.Webp:
                Ascii("RIFF", 0);
                Le32(4, size - 8);
                Ascii("WEBPVP8 ", 8);
                Le32(16, size - 20);
                Set(20, 0x10, 0x02, 0x00, 0x9D, 0x01, 0x2A, 1, 0, 1, 0);
                Fill(30, size);
                break;
            case FileKind.Webm:
                Set(0, 0x1A, 0x45, 0xDF, 0xA3, 0x87, 0x42, 0x82, 0x84);
                Ascii("webm", 8);
                Set(12, 0x18, 0x53, 0x80, 0x67, 0x01);
                Be32(20, size - 24);
                b[24] = 0xEC;
                b[25] = 0x01;
                Be32(29, size - 33);
                break;
            case FileKind.Mp4:
                Be32(0, 20);
                Ascii("ftypisom", 4);
                Be32(12, 0x200);
                Ascii("isom", 16);
                Be32(20, 8);
                Ascii("moov", 24);
                Be32(28, size - 28);
                Ascii("mdat", 32);
                Fill(36, size);
                break;
        }

        return b;
    }
}
