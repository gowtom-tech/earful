using System.Diagnostics.CodeAnalysis;

namespace Earful;

/// <summary>An event on its way to one publisher.</summary>
/// <param name="Id">The stable idempotency key, <c>{reportId}:{type}:{sequence}</c>.</param>
/// <param name="Type">The CloudEvents type.</param>
/// <param name="ReportId">The report (the CloudEvents subject).</param>
/// <param name="Json">The exact CloudEvent to send (sign these bytes).</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record OutboxEvent(string Id, string Type, Guid ReportId, string Json);

/// <summary>
/// Sends events somewhere durable (a webhook, a queue). Unlike <see cref="INotifier"/> it
/// <b>throws</b> when the event was not accepted, so the relay retries it. Consumers get each
/// event at least once and must treat <see cref="OutboxEvent.Id"/> as an idempotency key.
/// </summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public interface IEventPublisher
{
    /// <summary>Stable: deliveries are recorded under it. Renaming a publisher strands its pending events.</summary>
    string Name { get; }

    /// <summary>Carry the reply email in this publisher's events. Default false (docs/events.md#privacy).</summary>
    bool IncludeContactEmail => false;

    /// <summary>Sends one event; throws when it was not accepted.</summary>
    Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken);
}

/// <summary>One delivery to write: an event for one publisher.</summary>
/// <param name="EventId">The event id.</param>
/// <param name="Publisher">The publisher's name.</param>
/// <param name="Type">The event type.</param>
/// <param name="ReportId">The report.</param>
/// <param name="Payload">The serialised CloudEvent.</param>
/// <param name="CreatedAt">When it was written.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record OutboxEntry(string EventId, string Publisher, string Type, Guid ReportId, string Payload, DateTimeOffset CreatedAt);

/// <summary>A delivery the relay has leased.</summary>
/// <param name="Entry">What was written.</param>
/// <param name="Attempts">Attempts so far, counting this one.</param>
/// <param name="Lease">
/// This claim's lease token. Outcomes are recorded only under it, so a relay whose lease ran out
/// cannot overwrite what the relay that claimed the delivery next is doing.
/// </param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record ClaimedDelivery(OutboxEntry Entry, int Attempts, string Lease);

/// <summary>What is waiting for one publisher.</summary>
/// <param name="Pending">Not delivered yet (leased or waiting to retry included).</param>
/// <param name="Dead">Given up on, until re-driven.</param>
/// <param name="OldestPendingAt">When the oldest pending delivery was written; null when none.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record OutboxStats(long Pending, long Dead, DateTimeOffset? OldestPendingAt);

/// <summary>Which dead deliveries to send again; null matches any.</summary>
/// <param name="Publisher">Only this publisher's.</param>
/// <param name="EventId">Only this event.</param>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public sealed record RedriveFilter(string? Publisher = null, string? EventId = null);

/// <summary>
/// The transactional outbox: deliveries are written <b>in the same write</b> as the report or
/// status change they describe, one per (event, publisher), so a failing target never blocks or
/// duplicates the others. The MongoDB, PostgreSQL and memory stores implement it.
/// </summary>
[Experimental(Experimental.Events, UrlFormat = Experimental.Url)]
public interface IOutboxStore : ITriageStore
{
    /// <summary>Saves the report and its deliveries atomically; throws (storing neither) when it cannot.</summary>
    Task SaveWithEventsAsync(FeedbackReport report, IReadOnlyList<OutboxEntry> entries, CancellationToken cancellationToken = default);

    /// <summary>
    /// Sets the status and writes the deliveries <paramref name="entries"/> returns, atomically.
    /// <paramref name="entries"/> gets the change as the store sees it and may return none. False
    /// when there is no such report.
    /// </summary>
    Task<bool> SetStatusWithEventsAsync(
        Guid id, string status, string? resolution, Func<StatusChange, IReadOnlyList<OutboxEntry>> entries, CancellationToken cancellationToken = default);

    /// <summary>
    /// Leases up to <paramref name="limit"/> deliveries for <paramref name="publisher"/> due at
    /// <paramref name="now"/>, until <c>now + lease</c>, counting the attempt.
    /// </summary>
    Task<IReadOnlyList<ClaimedDelivery>> ClaimPendingAsync(
        string publisher, int limit, DateTimeOffset now, TimeSpan lease, CancellationToken cancellationToken = default);

    // The outcomes below apply only while the delivery is still pending under the lease token its
    // claim returned, and say whether they did: false means another claim holds it now (the lease
    // ran out), or it was already recorded.

    /// <summary>Records a delivery, if <paramref name="lease"/> still holds it.</summary>
    Task<bool> MarkDeliveredAsync(string eventId, string publisher, string lease, DateTimeOffset at, CancellationToken cancellationToken = default);

    /// <summary>Releases the lease and schedules the next attempt, if <paramref name="lease"/> still holds it.</summary>
    Task<bool> MarkFailedAsync(
        string eventId, string publisher, string lease, string lastError, DateTimeOffset nextAttemptAt, CancellationToken cancellationToken = default);

    /// <summary>Gives up, if <paramref name="lease"/> still holds it: the delivery stays, dead, until it is re-driven.</summary>
    Task<bool> MarkDeadAsync(string eventId, string publisher, string lease, string lastError, DateTimeOffset at, CancellationToken cancellationToken = default);

    /// <summary>
    /// Hands a leased delivery back unsent: due as before, the claim's attempt not counted, the last
    /// error kept. For a relay that stops, or whose lease is too short for another publish.
    /// </summary>
    Task<bool> ReleaseAsync(string eventId, string publisher, string lease, CancellationToken cancellationToken = default);

    /// <summary>Makes matching dead deliveries pending again, due at <paramref name="now"/>, attempts reset. Returns how many.</summary>
    Task<int> RedriveAsync(RedriveFilter filter, DateTimeOffset now, CancellationToken cancellationToken = default);

    /// <summary>
    /// Deletes deliveries delivered before <paramref name="before"/> (strictly earlier) and returns how many.
    /// Pending and dead deliveries, and reports, are never removed. For a host to run on a schedule.
    /// Optional: a store from before 0.3 that does not implement it throws <see cref="NotSupportedException"/>.
    /// </summary>
    Task<int> PurgeDeliveredAsync(DateTimeOffset before, CancellationToken cancellationToken = default) =>
        throw new NotSupportedException($"{GetType().Name} cannot purge delivered events.");

    /// <summary>Pending and dead counts and the oldest pending delivery.</summary>
    Task<OutboxStats> GetOutboxStatsAsync(string publisher, CancellationToken cancellationToken = default);
}
