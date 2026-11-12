using System.Collections.Concurrent;
using System.Diagnostics;
using System.Diagnostics.CodeAnalysis;
using System.Diagnostics.Metrics;
using System.Text.Json;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Earful;

/// <summary>Settings for report events and their relay.</summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed class EventOptions
{
    /// <summary>The CloudEvents <c>source</c>: who emits the events, e.g. "https://shop.example". Required with publishers.</summary>
    public string? Source { get; set; }

    /// <summary>Deliveries leased per publisher per pass. Default 20.</summary>
    public int BatchSize { get; set; } = 20;

    /// <summary>Attempts before a delivery is dead. Default 10 (about a day of backoff).</summary>
    public int MaxAttempts { get; set; } = 10;

    /// <summary>How long a lease lasts. Must be longer than <see cref="PublishTimeout"/>. Default 2 minutes.</summary>
    public TimeSpan Lease { get; set; } = TimeSpan.FromMinutes(2);

    /// <summary>Per-publish time limit. Default 30 s.</summary>
    public TimeSpan PublishTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>First retry delay; doubles each attempt, with jitter. Default 3 minutes.</summary>
    public TimeSpan BackoffBase { get; set; } = TimeSpan.FromMinutes(3);

    /// <summary>Longest retry delay. Default 12 hours.</summary>
    public TimeSpan BackoffMax { get; set; } = TimeSpan.FromHours(12);

    /// <summary>Pause between passes when there was nothing more to do. Default 5 s.</summary>
    public TimeSpan Interval { get; set; } = TimeSpan.FromSeconds(5);

    internal void Validate()
    {
        if (string.IsNullOrEmpty(Source))
            throw new InvalidOperationException("Earful events need a source: set EarfulOptions.Events.Source, e.g. to the site's https URL.");
        if (PublishTimeout >= Lease)
            throw new InvalidOperationException("Earful events: Lease must be longer than PublishTimeout, or a slow publish is sent twice.");
        if (MaxAttempts < 1 || BatchSize < 1)
            throw new InvalidOperationException("Earful events: MaxAttempts and BatchSize must be at least 1.");
    }
}

/// <summary>What one pass did for one publisher.</summary>
/// <param name="Claimed">Deliveries leased.</param>
/// <param name="Delivered">Accepted by the target.</param>
/// <param name="Failed">Failed, to be retried.</param>
/// <param name="Dead">Given up on.</param>
/// <param name="Released">Handed back unsent, for the next claim: the relay was stopping, or the lease was too short to send another.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record PublisherPass(int Claimed, int Delivered, int Failed, int Dead, int Released = 0);

/// <summary>Wraps a store so that saves and status changes write their events in the same write.</summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public static class EventingStore
{
    /// <summary>
    /// The store to use everywhere (the feedback service and triage tools). With no publishers it is
    /// <paramref name="store"/> itself; with publishers it throws unless the store has an outbox.
    /// </summary>
    public static IFeedbackStore Wrap(IFeedbackStore store, IReadOnlyList<IEventPublisher> publishers, EventOptions options, TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(publishers);
        ArgumentNullException.ThrowIfNull(options);
        if (publishers.Count == 0)
            return store;
        options.Validate();
        return new EventingOutboxStore(RequireOutbox(store, publishers), publishers, options.Source!, timeProvider ?? TimeProvider.System);
    }

    /// <summary>Fails loudly: tasks never fall back to best effort.</summary>
    internal static IOutboxStore RequireOutbox(IFeedbackStore store, IReadOnlyList<IEventPublisher> publishers)
    {
        if (store is not IOutboxStore outbox)
            throw new InvalidOperationException(
                $"Earful event publishers ({string.Join(", ", publishers.Select(p => p.Name))}) are configured, but the store {store.GetType().Name} has no outbox. "
                + "Use a store that implements IOutboxStore (MongoDB, PostgreSQL or the memory store), or remove the publishers.");
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in publishers)
        {
            if (string.IsNullOrEmpty(p.Name))
                throw new InvalidOperationException("Every Earful event publisher needs a name.");
            if (!names.Add(p.Name))
                throw new InvalidOperationException($"Two Earful event publishers are both named \"{p.Name}\".");
        }

        return outbox;
    }
}

/// <summary>Status changes that say who made them and why.</summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public static class TriageStoreEventExtensions
{
    /// <summary>
    /// Sets the status, putting <paramref name="details"/> (actor, reason, links) on the
    /// status_changed event when <paramref name="store"/> writes events. Other stores just set the
    /// status.
    /// </summary>
    public static Task<bool> SetStatusAsync(
        this ITriageStore store, Guid id, string status, string? resolution, StatusChangeDetails details, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(store);
        return store is EventingOutboxStore eventing
            ? eventing.SetStatusAsync(id, status, resolution, details, cancellationToken)
            : store.SetStatusAsync(id, status, resolution, cancellationToken);
    }
}

[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
internal sealed class EventingOutboxStore(IOutboxStore inner, IReadOnlyList<IEventPublisher> publishers, string source, TimeProvider time) : IOutboxStore
{
    public IOutboxStore Inner => inner;

    public Task SaveAsync(FeedbackReport report, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(report);
        var traceContext = EventTraceContext.Current;
        var createdAt = time.GetUtcNow();
        var id = ReportEvents.EventId(report.Id, ReportEventTypes.Created, 1);
        var entries = publishers
            .Select(p => new OutboxEntry(id, p.Name, ReportEventTypes.Created, report.Id, ReportEvents.Created(report, source, p.IncludeContactEmail, traceContext), createdAt))
            .ToList();
        return inner.SaveWithEventsAsync(report, entries, cancellationToken);
    }

    public Task<bool> SetStatusAsync(Guid id, string status, string? resolution = null, CancellationToken cancellationToken = default) =>
        SetStatusAsync(id, status, resolution, details: null, cancellationToken);

    public Task<bool> SetStatusAsync(Guid id, string status, string? resolution, StatusChangeDetails? details, CancellationToken cancellationToken)
    {
        // Read now, in the caller's context: the store may run the callback somewhere else.
        var traceContext = EventTraceContext.Current;
        return inner.SetStatusWithEventsAsync(id, status, resolution, change =>
        {
            if (change.PreviousStatus == change.Status)
                return [];
            var payload = ReportEvents.StatusChanged(
                change with { Actor = details?.Actor, Reason = details?.Reason, Links = details?.Links }, source, traceContext);
            var eventId = ReportEvents.EventId(id, ReportEventTypes.StatusChanged, change.Sequence);
            var createdAt = time.GetUtcNow();
            return [.. publishers.Select(p => new OutboxEntry(eventId, p.Name, ReportEventTypes.StatusChanged, id, payload, createdAt))];
        }, cancellationToken);
    }

    public Task<IReadOnlyList<FeedbackReport>> ListAsync(string? status = null, int limit = 50, CancellationToken cancellationToken = default) =>
        inner.ListAsync(status, limit, cancellationToken);

    public Task<FeedbackReport?> FindAsync(string idOrPrefix, CancellationToken cancellationToken = default) => inner.FindAsync(idOrPrefix, cancellationToken);

    public Task<AnonymizeResult> AnonymizeReporterAsync(string reporterId, CancellationToken cancellationToken = default) =>
        inner.AnonymizeReporterAsync(reporterId, cancellationToken);

    public Task SaveWithEventsAsync(FeedbackReport report, IReadOnlyList<OutboxEntry> entries, CancellationToken cancellationToken = default) =>
        inner.SaveWithEventsAsync(report, entries, cancellationToken);

    public Task<bool> SetStatusWithEventsAsync(
        Guid id, string status, string? resolution, Func<StatusChange, IReadOnlyList<OutboxEntry>> entries, CancellationToken cancellationToken = default) =>
        inner.SetStatusWithEventsAsync(id, status, resolution, entries, cancellationToken);

    public Task<IReadOnlyList<ClaimedDelivery>> ClaimPendingAsync(string publisher, int limit, DateTimeOffset now, TimeSpan lease, CancellationToken cancellationToken = default) =>
        inner.ClaimPendingAsync(publisher, limit, now, lease, cancellationToken);

    public Task<bool> MarkDeliveredAsync(string eventId, string publisher, string lease, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        inner.MarkDeliveredAsync(eventId, publisher, lease, at, cancellationToken);

    public Task<bool> MarkFailedAsync(
        string eventId, string publisher, string lease, string lastError, DateTimeOffset nextAttemptAt, CancellationToken cancellationToken = default) =>
        inner.MarkFailedAsync(eventId, publisher, lease, lastError, nextAttemptAt, cancellationToken);

    public Task<bool> MarkDeadAsync(string eventId, string publisher, string lease, string lastError, DateTimeOffset at, CancellationToken cancellationToken = default) =>
        inner.MarkDeadAsync(eventId, publisher, lease, lastError, at, cancellationToken);

    public Task<bool> ReleaseAsync(string eventId, string publisher, string lease, CancellationToken cancellationToken = default) =>
        inner.ReleaseAsync(eventId, publisher, lease, cancellationToken);

    public Task<int> RedriveAsync(RedriveFilter filter, DateTimeOffset now, CancellationToken cancellationToken = default) =>
        inner.RedriveAsync(filter, now, cancellationToken);

    public Task<int> PurgeDeliveredAsync(DateTimeOffset before, CancellationToken cancellationToken = default) =>
        inner.PurgeDeliveredAsync(before, cancellationToken);

    public Task<OutboxStats> GetOutboxStatsAsync(string publisher, CancellationToken cancellationToken = default) =>
        inner.GetOutboxStatsAsync(publisher, cancellationToken);
}

/// <summary>
/// Moves events from the outbox to each publisher, at least once: leases, exponential backoff with
/// jitter, dead-lettering after <see cref="EventOptions.MaxAttempts"/>. Each publisher is relayed on
/// its own, so a slow or failing one never holds up the others. Publishes metrics on the
/// <c>Earful</c> meter: <c>earful.events.pending</c>, <c>earful.events.dead</c>,
/// <c>earful.events.oldest_pending_age</c> (seconds), and the counters
/// <c>earful.events.delivered</c>, <c>earful.events.failed</c>, <c>earful.events.dead_lettered</c>,
/// all tagged with <c>publisher</c>.
/// </summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed partial class EventRelay : IDisposable
{
    /// <summary>The meter name (same as <see cref="EarfulTelemetry.MeterName"/>).</summary>
    public const string MeterName = EarfulTelemetry.MeterName;

    private readonly IOutboxStore _store;
    private readonly IReadOnlyList<IEventPublisher> _publishers;
    private readonly EventOptions _options;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly Func<double> _random;
    private readonly Meter _meter = new(MeterName);
    private readonly Counter<long> _delivered;
    private readonly Counter<long> _failed;
    private readonly Counter<long> _deadLettered;
    private readonly ConcurrentDictionary<string, OutboxStats> _lastStats = new(StringComparer.Ordinal);

    /// <summary>Creates a relay. Throws when the store has no outbox.</summary>
    public EventRelay(
        IFeedbackStore store,
        IEnumerable<IEventPublisher> publishers,
        EventOptions options,
        TimeProvider? timeProvider = null,
        ILogger<EventRelay>? logger = null,
        Func<double>? random = null)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(options);
        _publishers = [.. publishers ?? []];
        _store = EventingStore.RequireOutbox(store, _publishers);
        options.Validate();
        _options = options;
        _time = timeProvider ?? TimeProvider.System;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
        _random = random ?? Random.Shared.NextDouble;
        _delivered = _meter.CreateCounter<long>("earful.events.delivered", description: "Events accepted by a publisher.");
        _failed = _meter.CreateCounter<long>("earful.events.failed", description: "Failed deliveries that will be retried.");
        _deadLettered = _meter.CreateCounter<long>("earful.events.dead_lettered", description: "Deliveries given up on.");
        _meter.CreateObservableGauge("earful.events.pending", () => Measure(s => s.Pending), description: "Deliveries not made yet.");
        _meter.CreateObservableGauge("earful.events.dead", () => Measure(s => s.Dead), description: "Dead deliveries waiting for a re-drive.");
        _meter.CreateObservableGauge("earful.events.oldest_pending_age", () => Measure(s => s.OldestPendingAt is { } at ? (_time.GetUtcNow() - at).TotalSeconds : 0.0),
            unit: "s", description: "Age of the oldest delivery not made yet.");
    }

    /// <summary>The publishers relayed to.</summary>
    public IReadOnlyList<IEventPublisher> Publishers => _publishers;

    private IEnumerable<Measurement<T>> Measure<T>(Func<OutboxStats, T> pick)
        where T : struct =>
        _lastStats.Select(kv => new Measurement<T>(pick(kv.Value), new KeyValuePair<string, object?>("publisher", kv.Key)));

    /// <summary>The delay before the next attempt: base * 2^(attempts-1), capped, scaled by a random factor in [0.5, 1).</summary>
    public static TimeSpan BackoffDelay(int attempts, TimeSpan backoffBase, TimeSpan backoffMax, double random)
    {
        var exponential = Math.Min(backoffMax.TotalMilliseconds, backoffBase.TotalMilliseconds * Math.Pow(2, Math.Max(0, attempts - 1)));
        return TimeSpan.FromMilliseconds(Math.Round(exponential * (0.5 + (random / 2))));
    }

    /// <summary>
    /// One pass: leases due deliveries for each publisher, publishes and records them. When
    /// <paramref name="stopping"/> fires, what is leased but not yet sent is handed back.
    /// </summary>
    public async Task<IReadOnlyDictionary<string, PublisherPass>> RelayOnceAsync(CancellationToken stopping = default)
    {
        var passes = await Task.WhenAll(_publishers.Select(p => PassAsync(p, stopping))).ConfigureAwait(false);
        return _publishers.Select((p, i) => (p.Name, passes[i])).ToDictionary(x => x.Name, x => x.Item2, StringComparer.Ordinal);
    }

    /// <summary>What is waiting, per publisher; also refreshes the gauges.</summary>
    public async Task<IReadOnlyDictionary<string, OutboxStats>> GetStatsAsync(CancellationToken cancellationToken = default)
    {
        var result = new Dictionary<string, OutboxStats>(StringComparer.Ordinal);
        foreach (var p in _publishers)
        {
            var stats = await _store.GetOutboxStatsAsync(p.Name, cancellationToken).ConfigureAwait(false);
            _lastStats[p.Name] = stats;
            result[p.Name] = stats;
        }

        return result;
    }

    /// <summary>One pass for one publisher (the background service runs one loop per publisher).</summary>
    internal async Task<PublisherPass> PassAsync(IEventPublisher publisher, CancellationToken stopping)
    {
        // Each publisher in its own task, off the caller's synchronization context.
        await Task.Yield();
        IReadOnlyList<ClaimedDelivery> claimed;
        var claimedAt = _time.GetUtcNow();
        try
        {
            claimed = await _store.ClaimPendingAsync(publisher.Name, _options.BatchSize, claimedAt, _options.Lease, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            LogClaimFailed(_logger, ex, publisher.Name);
            return new PublisherPass(0, 0, 0, 0);
        }

        int delivered = 0, failed = 0, dead = 0, released = 0;
        var tag = new KeyValuePair<string, object?>("publisher", publisher.Name);
        var leaseEnds = claimedAt + _options.Lease;
        foreach (var delivery in claimed)
        {
            var entry = delivery.Entry;
            // Stopping, or a publish running to its timeout would outlast the lease (and another relay
            // could claim and send the event meanwhile): hand it back now for the next claim, attempt not spent.
            if (stopping.IsCancellationRequested || leaseEnds - _time.GetUtcNow() < _options.PublishTimeout)
            {
                if (await IgnoreFailure(_store.ReleaseAsync(entry.EventId, publisher.Name, delivery.Lease, CancellationToken.None)).ConfigureAwait(false))
                    released++;
                continue;
            }

            var publishResult = await PublishOneAsync(publisher, delivery, entry, tag).ConfigureAwait(false);
            switch (publishResult)
            {
                case PublishResult.Success:
                    delivered++;
                    break;
                case PublishResult.Dead:
                    dead++;
                    break;
                case PublishResult.Retry:
                    failed++;
                    break;
                case PublishResult.Released:
                    released++;
                    break;
                case PublishResult.None:
                    break;
            }
        }

        return new PublisherPass(claimed.Count, delivered, failed, dead, released);
    }

    private enum PublishResult { Success, Dead, Retry, Released, None }

    private async Task<PublishResult> PublishOneAsync(IEventPublisher publisher, ClaimedDelivery delivery, OutboxEntry entry, KeyValuePair<string, object?> tag)
    {
        Exception? failure = null;
        // One PRODUCER span per delivery, a child of the trace the event carries (its traceparent):
        // the delivery sits in the visitor's trace, however much later the relay sends it.
        using (var span = EarfulTelemetry.Source.StartActivity("earful.event.deliver", ActivityKind.Producer, TraceOf(entry.Payload)))
        using (var timeout = new CancellationTokenSource(_options.PublishTimeout, _time))
        {
            span?.SetTag("messaging.system", "earful");
            span?.SetTag("messaging.operation.type", "send");
            span?.SetTag("messaging.destination.name", publisher.Name);
            span?.SetTag("messaging.message.id", entry.EventId);
            span?.SetTag("earful.event.type", entry.Type);
            span?.SetTag("earful.report.id", entry.ReportId.ToString("D"));
            try
            {
                await publisher.PublishAsync(new OutboxEvent(entry.EventId, entry.Type, entry.ReportId, entry.Payload), timeout.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                failure = ex;
                span?.SetStatus(ActivityStatusCode.Error, ex.Message);
            }
        }

        if (failure is null)
            return await RecordSuccessAsync(entry, delivery, publisher.Name, tag).ConfigureAwait(false);

        var message = failure is OperationCanceledException ? $"timed out after {_options.PublishTimeout.TotalSeconds:0.#} s" : failure.Message;
        return await RecordFailureAsync(entry, delivery, publisher.Name, failure, message, tag).ConfigureAwait(false);
    }

    private async Task<PublishResult> RecordSuccessAsync(OutboxEntry entry, ClaimedDelivery delivery, string publisherName, KeyValuePair<string, object?> tag)
    {
        try
        {
            if (await _store.MarkDeliveredAsync(entry.EventId, publisherName, delivery.Lease, _time.GetUtcNow(), CancellationToken.None).ConfigureAwait(false))
            {
                _delivered.Add(1, tag);
                return PublishResult.Success;
            }
            LogLeaseLost(_logger, publisherName, entry.EventId);
            return PublishResult.Released;
        }
        catch (Exception ex)
        {
            // Sent but not recorded: it will be sent again. Consumers deduplicate by id.
            LogRecordFailed(_logger, ex, publisherName, entry.EventId);
            return PublishResult.None;
        }
    }

    private async Task<PublishResult> RecordFailureAsync(OutboxEntry entry, ClaimedDelivery delivery, string publisherName, Exception failure, string message, KeyValuePair<string, object?> tag)
    {
        try
        {
            if (delivery.Attempts >= _options.MaxAttempts)
                return await HandleDeadAsync(entry, delivery, publisherName, failure, message, tag).ConfigureAwait(false);

            return await HandleRetryAsync(entry, delivery, publisherName, failure, message, tag).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            LogRecordFailed(_logger, ex, publisherName, entry.EventId);
            return PublishResult.Retry;
        }
    }

    private async Task<PublishResult> HandleDeadAsync(OutboxEntry entry, ClaimedDelivery delivery, string publisherName, Exception failure, string message, KeyValuePair<string, object?> tag)
    {
        if (!await _store.MarkDeadAsync(entry.EventId, publisherName, delivery.Lease, message, _time.GetUtcNow(), CancellationToken.None).ConfigureAwait(false))
        {
            LogLeaseLost(_logger, publisherName, entry.EventId);
            return PublishResult.Released;
        }
        _deadLettered.Add(1, tag);
        LogDead(_logger, failure, publisherName, entry.EventId, delivery.Attempts);
        return PublishResult.Dead;
    }

    private async Task<PublishResult> HandleRetryAsync(OutboxEntry entry, ClaimedDelivery delivery, string publisherName, Exception failure, string message, KeyValuePair<string, object?> tag)
    {
        var next = _time.GetUtcNow() + BackoffDelay(delivery.Attempts, _options.BackoffBase, _options.BackoffMax, _random());
        if (!await _store.MarkFailedAsync(entry.EventId, publisherName, delivery.Lease, message, next, CancellationToken.None).ConfigureAwait(false))
        {
            LogLeaseLost(_logger, publisherName, entry.EventId);
            return PublishResult.Released;
        }
        _failed.Add(1, tag);
        LogRetry(_logger, failure, publisherName, entry.EventId, delivery.Attempts, next);
        return PublishResult.Retry;
    }

    /// <summary>The trace an event carries (its CloudEvents traceparent/tracestate), or none.</summary>
    private static ActivityContext TraceOf(string payload)
    {
        try
        {
            using var doc = JsonDocument.Parse(payload);
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty("traceparent", out var tp) && tp.ValueKind == JsonValueKind.String
                && ActivityContext.TryParse(tp.GetString(), root.TryGetProperty("tracestate", out var ts) && ts.ValueKind == JsonValueKind.String ? ts.GetString() : null, isRemote: true, out var context))
                return context;
        }
        catch (JsonException)
        {
            // Not JSON: an event type of someone else's. Delivered all the same, in a trace of its own.
        }

        return default;
    }

    private static async Task<bool> IgnoreFailure(Task<bool> task)
    {
        try
        {
            return await task.ConfigureAwait(false);
        }
        catch (Exception)
        {
            // The lease runs out on its own.
            return false;
        }
    }

    /// <inheritdoc />
    public void Dispose() => _meter.Dispose();

    [LoggerMessage(Level = LogLevel.Warning, Message = "Earful could not read the event outbox for {Publisher}")]
    private static partial void LogClaimFailed(ILogger logger, Exception ex, string publisher);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Earful could not record the outcome of event {EventId} for {Publisher}; it will be sent again")]
    private static partial void LogRecordFailed(ILogger logger, Exception ex, string publisher, string eventId);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Earful event {EventId}'s lease for {Publisher} ran out while it was being published; it may be sent again")]
    private static partial void LogLeaseLost(ILogger logger, string publisher, string eventId);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Earful event {EventId} failed for {Publisher} (attempt {Attempts}); retrying at {NextAttemptAt}")]
    private static partial void LogRetry(ILogger logger, Exception ex, string publisher, string eventId, int attempts, DateTimeOffset nextAttemptAt);

    [LoggerMessage(Level = LogLevel.Error, Message = "Earful gave up on event {EventId} for {Publisher} after {Attempts} attempts; re-drive it once the target is fixed")]
    private static partial void LogDead(ILogger logger, Exception ex, string publisher, string eventId, int attempts);
}

/// <summary>Runs the <see cref="EventRelay"/> in the background (registered by <c>AddEventPublisher</c>).</summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed class EventRelayService(EventRelay relay, EventOptions options, TimeProvider? timeProvider = null) : BackgroundService
{
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;

    /// <inheritdoc />
    protected override Task ExecuteAsync(CancellationToken stoppingToken)
    {
        ArgumentNullException.ThrowIfNull(options);

        // One loop per publisher, each on its own schedule: a slow or failing target never holds up the others.
        return Task.WhenAll(relay.Publishers.Select(p => LoopAsync(p, stoppingToken)));
    }

    private async Task LoopAsync(IEventPublisher publisher, CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var busy = false;
            try
            {
                var pass = await relay.PassAsync(publisher, stoppingToken).ConfigureAwait(false);

                // More may be waiting; not when everything claimed was handed back, which would only spin.
                busy = pass.Claimed == options.BatchSize && pass.Released < pass.Claimed;
                await relay.GetStatsAsync(stoppingToken).ConfigureAwait(false);
            }
            catch (Exception) when (!stoppingToken.IsCancellationRequested)
            {
                // The pass logs its own failures; a stats read failing just skips this refresh.
            }
            catch (OperationCanceledException)
            {
                return;
            }

            if (busy)
                continue;
            try
            {
                await Task.Delay(options.Interval, _time, stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }
        }
    }
}
