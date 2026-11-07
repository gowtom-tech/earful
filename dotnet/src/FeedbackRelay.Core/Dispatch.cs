using System.Threading.Channels;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace FeedbackRelay;

/// <summary>Delivers before the response is sent. Simple and predictable; the response waits for the chat.</summary>
public sealed class InlineDispatcher : IFeedbackDispatcher
{
    /// <summary>The shared instance.</summary>
    public static InlineDispatcher Instance { get; } = new();

    /// <inheritdoc />
    public async ValueTask DispatchAsync(FeedbackNotification notification, DeliverNotification deliver, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(deliver);
        await deliver(notification, cancellationToken).ConfigureAwait(false);
    }
}

/// <summary>Options for <see cref="NotificationQueue"/>.</summary>
public sealed class NotificationQueueOptions
{
    /// <summary>Notifications waiting at most; when full, new ones are dropped and logged. Default 200.</summary>
    public int Capacity { get; set; } = 200;

    /// <summary>
    /// Bytes of files the queue may hold in memory (default 48 MiB). Over it, a notification is
    /// queued without its files and says they were stored but are not shown.
    /// </summary>
    public long FileBudgetBytes { get; set; } = 48L * 1024 * 1024;
}

/// <summary>
/// The default for long-running servers: delivery happens one at a time on
/// <see cref="NotificationQueueWorker"/>, off the request, so a slow or failing chat service never
/// delays or fails a response. Bounded in count and in memory.
/// </summary>
public sealed class NotificationQueue : IFeedbackDispatcher
{
    private readonly Channel<Item> _channel;
    private readonly long _fileBudget;
    private readonly ILogger _logger;
    private long _queuedBytes;

    /// <summary>Creates a queue.</summary>
    public NotificationQueue(NotificationQueueOptions? options = null, ILogger<NotificationQueue>? logger = null)
    {
        options ??= new NotificationQueueOptions();
        _fileBudget = options.FileBudgetBytes;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
        // Wait mode makes TryWrite answer false when full, so a dropped notification is known and logged.
        _channel = Channel.CreateBounded<Item>(new BoundedChannelOptions(options.Capacity) { FullMode = BoundedChannelFullMode.Wait });
    }

    /// <summary>Bytes of files currently held.</summary>
    public long QueuedFileBytes => Interlocked.Read(ref _queuedBytes);

    /// <summary>Notifications waiting.</summary>
    public int Count => _channel.Reader.Count;

    /// <inheritdoc />
    public ValueTask DispatchAsync(FeedbackNotification notification, DeliverNotification deliver, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(notification);
        ArgumentNullException.ThrowIfNull(deliver);
        var size = SizeOf(notification);
        if (size > 0 && Interlocked.Add(ref _queuedBytes, size) > _fileBudget)
        {
            Interlocked.Add(ref _queuedBytes, -size);
            _logger.LogWarning("Feedback notification files are over the queue's memory budget; sending the text alone ({ReportId})", notification.ReportId);
            notification = notification with
            {
                Files = [],
                FilesNote = notification.FilesNote ?? $"{notification.Files.Count} stored, not shown here",
            };
            size = 0;
        }

        if (!_channel.Writer.TryWrite(new Item(notification, deliver, size)))
        {
            Interlocked.Add(ref _queuedBytes, -size);
            _logger.LogWarning("Feedback notification queue is full; dropped ({ReportId})", notification.ReportId);
        }

        return ValueTask.CompletedTask;
    }

    /// <summary>Delivers everything queued so far, then returns (tests, graceful shutdown).</summary>
    public async Task DrainAsync(CancellationToken cancellationToken = default)
    {
        while (_channel.Reader.TryRead(out var item))
            await DeliverAsync(item, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Delivers until cancelled. Run by <see cref="NotificationQueueWorker"/>.</summary>
    public async Task ProcessAsync(CancellationToken cancellationToken)
    {
        try
        {
            await foreach (var item in _channel.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
                await DeliverAsync(item, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // Shutting down.
        }
    }

    private async Task DeliverAsync(Item item, CancellationToken cancellationToken)
    {
        Interlocked.Add(ref _queuedBytes, -item.Size);
        try
        {
            await item.Deliver(item.Notification, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            _logger.LogWarning(ex, "Feedback notification could not be delivered ({ReportId})", item.Notification.ReportId);
        }
    }

    private static long SizeOf(FeedbackNotification notification) => notification.Files.Sum(f => (long)f.Bytes.Length);

    private sealed record Item(FeedbackNotification Notification, DeliverNotification Deliver, long Size);
}

/// <summary>Runs <see cref="NotificationQueue.ProcessAsync"/> for the life of the host.</summary>
public sealed class NotificationQueueWorker(NotificationQueue queue) : BackgroundService
{
    /// <inheritdoc />
    protected override Task ExecuteAsync(CancellationToken stoppingToken) => queue.ProcessAsync(stoppingToken);
}
