using System.Collections.Concurrent;
using System.Diagnostics.CodeAnalysis;

namespace Earful.Testing;

/// <summary>A delivery in the memory outbox.</summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public sealed record MemoryDelivery
{
    /// <summary>What was written.</summary>
    public required OutboxEntry Entry { get; init; }

    /// <summary>"pending", "delivered" or "dead".</summary>
    public string State { get; set; } = "pending";

    /// <summary>Attempts so far.</summary>
    public int Attempts { get; set; }

    /// <summary>When it is next due.</summary>
    public DateTimeOffset NextAttemptAt { get; set; }

    /// <summary>Leased until.</summary>
    public DateTimeOffset LockedUntil { get; set; } = DateTimeOffset.UnixEpoch;

    /// <summary>The token of the claim holding it, or null.</summary>
    public string? Lease { get; set; }

    /// <summary>When it was delivered, or null.</summary>
    public DateTimeOffset? DeliveredAt { get; set; }

    /// <summary>The last failure.</summary>
    public string? LastError { get; set; }

    /// <summary>The serialised event (anonymisation rewrites it).</summary>
    public required string Payload { get; set; }

    /// <summary>Write order, to break ties between deliveries written at the same instant.</summary>
    public long Sequence { get; init; }
}

#pragma warning disable EARFUL001 // because: the memory store implements the experimental outbox so hosts can test events; its stable members are unchanged
/// <summary>Reports, and their event outbox, in memory. For tests and local development: everything is lost on restart.</summary>
public sealed class MemoryFeedbackStore : IOutboxStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<Guid, int> _statusChanges = [];
    private long _written;

    /// <summary>Every report, by id.</summary>
    public ConcurrentDictionary<Guid, FeedbackReport> Reports { get; } = new();

    /// <summary>Every delivery, by (event id, publisher).</summary>
    [Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
    public ConcurrentDictionary<(string EventId, string Publisher), MemoryDelivery> Outbox { get; } = new();

    /// <inheritdoc />
    public Task SaveWithEventsAsync(FeedbackReport report, IReadOnlyList<OutboxEntry> entries, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(report);
        ArgumentNullException.ThrowIfNull(entries);
        lock (_gate)
        {
            if (!Reports.TryAdd(report.Id, report))
                throw new InvalidOperationException($"A report with id {report.Id} already exists.");
            foreach (var entry in entries)
                Add(entry);
        }

        return Task.CompletedTask;
    }

    /// <inheritdoc />
    public Task<bool> SetStatusWithEventsAsync(
        Guid id, string status, string? resolution, Func<StatusChange, IReadOnlyList<OutboxEntry>> entries, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(entries);
        lock (_gate)
        {
            if (!Reports.TryGetValue(id, out var report))
                return Task.FromResult(false);
            var sequence = _statusChanges.GetValueOrDefault(id) + 1;
            var changedAt = DateTimeOffset.UtcNow;
            var written = entries(new StatusChange(id, report.Status, status, resolution, changedAt, sequence));
            Reports[id] = report with { Status = status, Resolution = resolution, ResolvedAt = FeedbackStatus.IsOpen(status) ? null : changedAt };
            if (written.Count > 0)
            {
                _statusChanges[id] = sequence;
                foreach (var entry in written)
                    Add(entry);
            }
        }

        return Task.FromResult(true);
    }

    private void Add(OutboxEntry entry)
    {
        if (!Outbox.TryAdd((entry.EventId, entry.Publisher), new MemoryDelivery { Entry = entry, Payload = entry.Payload, NextAttemptAt = entry.CreatedAt, Sequence = ++_written }))
            throw new InvalidOperationException($"Delivery {entry.EventId} for {entry.Publisher} already exists.");
    }

    /// <inheritdoc />
    public Task<IReadOnlyList<ClaimedDelivery>> ClaimPendingAsync(string publisher, int limit, DateTimeOffset now, TimeSpan lease, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            var due = Outbox.Values
                .Where(d => d.Entry.Publisher == publisher && d.State == "pending" && d.NextAttemptAt <= now && d.LockedUntil <= now)
                .OrderBy(d => d.Entry.CreatedAt)
                .ThenBy(d => d.Sequence)
                .Take(limit)
                .ToList();
            var token = Guid.NewGuid().ToString();
            foreach (var d in due)
            {
                d.Attempts++;
                d.LockedUntil = now + lease;
                d.Lease = token;
            }

            return Task.FromResult<IReadOnlyList<ClaimedDelivery>>([.. due.Select(d => new ClaimedDelivery(d.Entry with { Payload = d.Payload }, d.Attempts, token))]);
        }
    }

    /// <summary>Changes the delivery only while it is pending under <paramref name="lease"/>.</summary>
    private Task<bool> Update(string eventId, string publisher, string lease, Action<MemoryDelivery> change)
    {
        lock (_gate)
        {
            if (!Outbox.TryGetValue((eventId, publisher), out var d) || d.State != "pending" || d.Lease != lease)
                return Task.FromResult(false);
            change(d);
            (d.LockedUntil, d.Lease) = (DateTimeOffset.UnixEpoch, null);
            return Task.FromResult(true);
        }
    }

    /// <inheritdoc />
    public Task<bool> MarkDeliveredAsync(string eventId, string publisher, string lease, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        Update(eventId, publisher, lease, d => (d.State, d.DeliveredAt, d.LastError) = ("delivered", at, null));

    /// <inheritdoc />
    public Task<bool> MarkFailedAsync(
        string eventId, string publisher, string lease, string lastError, DateTimeOffset nextAttemptAt, CancellationToken cancellationToken = default) =>
        Update(eventId, publisher, lease, d => (d.NextAttemptAt, d.LastError) = (nextAttemptAt, lastError));

    /// <inheritdoc />
    public Task<bool> MarkDeadAsync(string eventId, string publisher, string lease, string lastError, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        Update(eventId, publisher, lease, d => (d.State, d.LastError) = ("dead", lastError));

    /// <inheritdoc />
    public Task<bool> ReleaseAsync(string eventId, string publisher, string lease, CancellationToken cancellationToken = default) =>
        Update(eventId, publisher, lease, d => d.Attempts--);

    /// <inheritdoc />
    public Task<int> RedriveAsync(RedriveFilter filter, DateTimeOffset now, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(filter);
        lock (_gate)
        {
            var count = 0;
            foreach (var d in Outbox.Values.Where(d => d.State == "dead"
                && (filter.Publisher is null || d.Entry.Publisher == filter.Publisher)
                && (filter.EventId is null || d.Entry.EventId == filter.EventId)))
            {
                (d.State, d.Attempts, d.NextAttemptAt, d.LockedUntil) = ("pending", 0, now, DateTimeOffset.UnixEpoch);
                count++;
            }

            return Task.FromResult(count);
        }
    }

    /// <inheritdoc />
    public Task<int> PurgeDeliveredAsync(DateTimeOffset before, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            var count = 0;
            foreach (var d in Outbox.Values.Where(d => d.State == "delivered" && d.DeliveredAt.HasValue && d.DeliveredAt.Value < before))
            {
                Outbox.TryRemove((d.Entry.EventId, d.Entry.Publisher), out _);
                count++;
            }

            return Task.FromResult(count);
        }
    }

    /// <inheritdoc />
    public Task<OutboxStats> GetOutboxStatsAsync(string publisher, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            var mine = Outbox.Values.Where(d => d.Entry.Publisher == publisher).ToList();
            var pending = mine.Where(d => d.State == "pending").ToList();
            return Task.FromResult(new OutboxStats(
                pending.Count, mine.Count(d => d.State == "dead"), pending.Count == 0 ? null : pending.Min(d => d.Entry.CreatedAt)));
        }
    }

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
    public Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default) =>
        SetStatusWithEventsAsync(id, status, resolution, _ => [], cancellationToken);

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
            lock (_gate)
            {
                foreach (var d in Outbox.Values.Where(d => d.Entry.ReportId == report.Id))
                    d.Payload = ReportEvents.Anonymize(d.Payload);
            }
        }

        return Task.FromResult(new AnonymizeResult(count, keys));
    }
}
#pragma warning restore EARFUL001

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

/// <summary>Remembers every event it is given; set <see cref="Down"/> to make it fail like an unreachable target.</summary>
/// <param name="name">The publisher's name.</param>
/// <param name="includeContactEmail">Whether its events carry the reply email.</param>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public sealed class RecordingPublisher(string name = "recording", bool includeContactEmail = false) : IEventPublisher
{
    /// <summary>What it accepted, in order.</summary>
    public ConcurrentQueue<OutboxEvent> Events { get; } = new();

    /// <summary>When true, every publish throws.</summary>
    public bool Down { get; set; }

    /// <inheritdoc />
    public string Name => name;

    /// <inheritdoc />
    public bool IncludeContactEmail => includeContactEmail;

    /// <inheritdoc />
    public Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
    {
        if (Down)
            throw new InvalidOperationException($"{name} is down");
        Events.Enqueue(outboxEvent);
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
/// the same bytes as sampleFile() in @earful-dev/core/testing.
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
        FileKind.Webm => 61,
        FileKind.Mp4 => 339,
        _ => throw new ArgumentOutOfRangeException(nameof(kind)),
    };

    /// <summary>
    /// A structurally valid file of <paramref name="kind"/>, exactly <paramref name="size"/> bytes long
    /// (by default 64, or the kind's minimum when larger), with nothing the sanitizer would change: a
    /// 1x1 picture or video. Not decodable.
    /// </summary>
    public static byte[] Create(FileKind kind, int? size = null)
    {
        var min = MinimumSize(kind);
        return Build(kind, size ?? Math.Max(64, min), min);
    }

    private static byte[] Build(FileKind kind, int size, int min)
    {
        if (size < min || (kind == FileKind.Gif && size == min + 1))
            throw new ArgumentOutOfRangeException(nameof(size), size, $"a {kind} sample needs at least {min} bytes");
        if (kind == FileKind.Webp && size % 2 == 1)
            throw new ArgumentOutOfRangeException(nameof(size), size, "a WebP (RIFF) file always has an even length");

        var b = new byte[size];
        var w = new Writer(b);
        switch (kind)
        {
            case FileKind.Png: BuildPng(w, size); break;
            case FileKind.Jpeg: BuildJpeg(w, size); break;
            case FileKind.Gif: BuildGif(w, size); break;
            case FileKind.Webp: BuildWebp(w, size); break;
            case FileKind.Webm: BuildWebm(w, size); break;
            case FileKind.Mp4: BuildMp4(w, size); break;
        }
        return b;
    }

    private static void BuildPng(Writer w, int size) =>
        w
            .Bytes(0, 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13)
            .Ascii("IHDR", 12)
            .Bytes(16, 0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0)
            .Be32(33, size - 57)
            .Ascii("IDAT", 37)
            .Fill(41, size - 16)
            .Ascii("IEND", size - 8)
            .Bytes(size - 4, 0xAE, 0x42, 0x60, 0x82);

    private static void BuildJpeg(Writer w, int size) =>
        w
            .Bytes(0, 0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00)
            .Bytes(20, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00)
            .Bytes(33, 0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00)
            .Fill(43, size - 2)
            .Bytes(size - 2, 0xFF, 0xD9);

    private static void BuildGif(Writer w, int size)
    {
        w.Ascii("GIF89a", 0).Bytes(6, 1, 0, 1, 0, 0, 0, 0, 0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2);
        var at = 24;
        var left = size - 26;
        while (left > 0)
        {
            var block = left == 257 ? 255 : Math.Min(left, 256);
            w.Data[at] = (byte)(block - 1);
            w.Fill(at + 1, at + block);
            at += block;
            left -= block;
        }
        w.Data[size - 1] = 0x3B;
    }

    private static void BuildWebp(Writer w, int size) =>
        w
            .Ascii("RIFF", 0)
            .Le32(4, size - 8)
            .Ascii("WEBPVP8 ", 8)
            .Le32(16, size - 20)
            .Bytes(20, 0x10, 0x02, 0x00, 0x9D, 0x01, 0x2A, 1, 0, 1, 0)
            .Fill(30, size);

    // EBML header, Segment, Tracks with one 1x1 video track (number 1, V_VP8), then a zeroed Void as padding.
    private static void BuildWebm(Writer w, int size) =>
        w
            .Bytes(0, 0x1A, 0x45, 0xDF, 0xA3, 0x87, 0x42, 0x82, 0x84)
            .Ascii("webm", 8)
            .Bytes(12, 0x18, 0x53, 0x80, 0x67, 0x01)
            .Be32(20, size - 24)
            .Bytes(24, 0x16, 0x54, 0xAE, 0x6B, 0x97, 0xAE, 0x95, 0xD7, 0x81, 0x01, 0x83, 0x81, 0x01, 0x86, 0x85, 0x56, 0x5F, 0x56, 0x50, 0x38, 0xE0, 0x86, 0xB0, 0x81, 0x01, 0xBA, 0x81, 0x01)
            .Be32(57, size - 61)
            .With(w => { w.Data[52] = 0xEC; w.Data[53] = 0x01; });

    private static void BuildMp4(Writer w, int size)
    {
        void Box(int at, int length, string type) { w.Be32(at, length); w.Ascii(type, at + 4); }
        // ftyp, moov > trak (tkhd 1x1, mdia > hdlr vide, minf > stbl > stsd avc1 1x1 with an avcC
        // holding a 16x16 SPS, stco -> mdat), then an mdat of zeros: it holds no samples, and the
        // sanitizer zeroes the bytes no sample covers.
        Box(0, 20, "ftyp");
        w.Ascii("isom", 8).Be32(12, 0x200).Ascii("isom", 16);
        Box(20, 310, "moov");
        Box(28, 302, "trak");
        Box(36, 92, "tkhd");
        w.Data[47] = 3;
        foreach (var (at, v) in new[] { (84, 0x10000), (100, 0x10000), (116, 0x40000000), (120, 0x10000), (124, 0x10000) })
            w.Be32(at, v);
        Box(128, 202, "mdia");
        Box(136, 33, "hdlr");
        w.Ascii("vide", 152);
        Box(169, 161, "minf");
        Box(177, 153, "stbl");
        Box(185, 125, "stsd");
        w.Be32(197, 1);
        // avc1 sample entry: data reference index, width, height, frame count, depth, pre_defined.
        Box(201, 109, "avc1");
        foreach (var (at, v) in new[] { (215, 1), (233, 1), (235, 1), (249, 1), (283, 0x18), (285, 0xFFFF) })
            w.Be16(at, (ushort)v);
        w.Be32(237, 0x480000).Be32(241, 0x480000);
        // avcC: version 1, baseline level 5.2, 4-byte NAL lengths, one SPS (16x16), no PPS.
        Box(287, 23, "avcC");
        w.Bytes(295, 1, 0x42, 0xC0, 0x34, 0xFF, 0xE1, 0, 6, 0x67, 0x42, 0xC0, 0x34, 0xDA, 0x79, 0);
        Box(310, 20, "stco");
        w.Be32(322, 1).Be32(326, 338);
        Box(330, size - 330, "mdat");
    }

    private readonly struct Writer
    {
        internal byte[] Data { get; }
        internal Writer(byte[] data) { Data = data; }
        internal Writer Bytes(int at, params byte[] values) { values.CopyTo(Data, at); return this; }
        internal Writer Ascii(string text, int at) { System.Text.Encoding.ASCII.GetBytes(text).CopyTo(Data, at); return this; }
        internal Writer Fill(int from, int to) { for (var i = from; i < to; i++) Data[i] = (byte)(i % 251); return this; }
        internal Writer Be32(int at, int value) { System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(Data.AsSpan(at), value); return this; }
        internal Writer Le32(int at, int value) { System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(Data.AsSpan(at), value); return this; }
        internal Writer Be16(int at, ushort value) { System.Buffers.Binary.BinaryPrimitives.WriteUInt16BigEndian(Data.AsSpan(at), value); return this; }
        internal Writer With(Action<Writer> action) { action(this); return this; }
    }
}
