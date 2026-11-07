namespace FeedbackRelay;

/// <summary>
/// An in-memory token bucket per key. Per process: behind several replicas each has its own budget,
/// which is usually fine for a flood guard; implement <see cref="IFeedbackRateLimiter"/> over a
/// shared store (e.g. Redis) if it is not.
/// </summary>
public sealed class TokenBucketRateLimiter : IFeedbackRateLimiter
{
    private readonly double _capacity;
    private readonly double _refillPerSecond;
    private readonly int _maxKeys;
    private readonly TimeProvider _time;
    private readonly Dictionary<string, LinkedListNode<Bucket>> _buckets = new(StringComparer.Ordinal);
    private readonly LinkedList<Bucket> _recency = new(); // least recently used first
    private readonly Lock _lock = new();

    /// <summary>Creates a limiter.</summary>
    /// <param name="capacity">Requests allowed in a burst.</param>
    /// <param name="refillPerSecond">Tokens added back per second; 0 means never.</param>
    /// <param name="maxKeys">Keys remembered at most; the least recently used are forgotten first.</param>
    /// <param name="timeProvider">The clock (tests).</param>
    public TokenBucketRateLimiter(double capacity, double refillPerSecond, int maxKeys = 10_000, TimeProvider? timeProvider = null)
    {
        _capacity = capacity;
        _refillPerSecond = refillPerSecond;
        _maxKeys = maxKeys;
        _time = timeProvider ?? TimeProvider.System;
    }

    /// <inheritdoc />
    public ValueTask<RateLimitDecision> TakeAsync(string key, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(key);
        var now = _time.GetTimestamp();
        lock (_lock)
        {
            var tokens = _capacity;
            if (_buckets.Remove(key, out var node))
            {
                var elapsed = _time.GetElapsedTime(node.Value.At, now).TotalSeconds;
                tokens = Math.Min(_capacity, node.Value.Tokens + (elapsed * _refillPerSecond));
                _recency.Remove(node);
            }

            var allowed = tokens >= 1;
            if (allowed)
                tokens -= 1;
            _buckets[key] = _recency.AddLast(new Bucket(key, tokens, now));
            while (_buckets.Count > _maxKeys && _recency.First is { } oldest)
            {
                _buckets.Remove(oldest.Value.Key);
                _recency.RemoveFirst();
            }

            if (allowed)
                return ValueTask.FromResult(RateLimitDecision.Allow);
            var retry = _refillPerSecond > 0 ? Math.Max(1, (int)Math.Ceiling((1 - tokens) / _refillPerSecond)) : 3600;
            return ValueTask.FromResult(new RateLimitDecision(false, retry));
        }
    }

    /// <summary>Forgets every key (tests).</summary>
    public void Reset()
    {
        lock (_lock)
        {
            _buckets.Clear();
            _recency.Clear();
        }
    }

    private sealed record Bucket(string Key, double Tokens, long At);
}
