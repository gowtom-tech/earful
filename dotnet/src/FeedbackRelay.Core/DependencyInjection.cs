using FeedbackRelay;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Settings for <see cref="FeedbackRelayServiceCollectionExtensions.AddFeedbackRelay"/>.</summary>
public sealed class FeedbackRelayOptions : FeedbackServiceOptions
{
    /// <summary>The in-process notification queue (the default dispatcher).</summary>
    public NotificationQueueOptions Queue { get; } = new();

    /// <summary>Requests per burst for the built-in rate limiter. Default 10. Set <see cref="RateLimitEnabled"/> false to turn it off.</summary>
    public double RateLimitCapacity { get; set; } = 10;

    /// <summary>Tokens refilled per second. Default 10 a minute.</summary>
    public double RateLimitRefillPerSecond { get; set; } = 10.0 / 60;

    /// <summary>Whether the built-in rate limiter runs. Default true.</summary>
    public bool RateLimitEnabled { get; set; } = true;
}

/// <summary>Chains adapter registrations: <c>services.AddFeedbackRelay().AddMongoFeedbackStore(...)</c>.</summary>
/// <param name="Services">The service collection.</param>
public sealed record FeedbackRelayBuilder(IServiceCollection Services)
{
    /// <summary>Uses this report store.</summary>
    public FeedbackRelayBuilder AddStore<TStore>(Func<IServiceProvider, TStore> factory)
        where TStore : class, IFeedbackStore
    {
        Services.AddSingleton(factory);
        Services.AddSingleton<IFeedbackStore>(sp => sp.GetRequiredService<TStore>());
        if (typeof(ITriageStore).IsAssignableFrom(typeof(TStore)))
            Services.AddSingleton(sp => (ITriageStore)sp.GetRequiredService<TStore>());
        return this;
    }

    /// <summary>Uses this file store.</summary>
    public FeedbackRelayBuilder AddFileStore<TFiles>(Func<IServiceProvider, TFiles> factory)
        where TFiles : class, IFileStore
    {
        Services.AddSingleton(factory);
        Services.AddSingleton<IFileStore>(sp => sp.GetRequiredService<TFiles>());
        return this;
    }

    /// <summary>Adds a notifier (each one is independent).</summary>
    public FeedbackRelayBuilder AddNotifier<TNotifier>(Func<IServiceProvider, TNotifier> factory)
        where TNotifier : class, INotifier
    {
        Services.AddSingleton(factory);
        Services.AddSingleton<INotifier>(sp => sp.GetRequiredService<TNotifier>());
        return this;
    }

    /// <summary>Replaces the dispatcher, e.g. with <see cref="InlineDispatcher"/>.</summary>
    public FeedbackRelayBuilder UseDispatcher(IFeedbackDispatcher dispatcher)
    {
        Services.RemoveAll<IFeedbackDispatcher>();
        Services.AddSingleton(dispatcher);
        return this;
    }

    /// <summary>Replaces the rate limiter, e.g. with one backed by Redis.</summary>
    public FeedbackRelayBuilder UseRateLimiter(IFeedbackRateLimiter limiter)
    {
        Services.RemoveAll<IFeedbackRateLimiter>();
        Services.AddSingleton(limiter);
        return this;
    }
}

/// <summary>Registers feedback-relay.</summary>
public static class FeedbackRelayServiceCollectionExtensions
{
    /// <summary>
    /// Registers the <see cref="FeedbackService"/>, the in-process notification queue and its worker,
    /// and the rate limiter. Add a store (required), a file store and notifiers with the returned builder.
    /// </summary>
    public static FeedbackRelayBuilder AddFeedbackRelay(this IServiceCollection services, Action<FeedbackRelayOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        var options = new FeedbackRelayOptions();
        configure?.Invoke(options);
        services.AddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(sp => new NotificationQueue(options.Queue, sp.GetService<ILogger<NotificationQueue>>()));
        services.TryAddSingleton<IFeedbackDispatcher>(sp => sp.GetRequiredService<NotificationQueue>());
        services.AddHostedService<NotificationQueueWorker>();
        services.TryAddSingleton<IFeedbackRateLimiter>(sp =>
            new TokenBucketRateLimiter(options.RateLimitCapacity, options.RateLimitRefillPerSecond, timeProvider: sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton(sp => new FeedbackService(
            sp.GetService<IFeedbackStore>() ?? throw new InvalidOperationException(
                "feedback-relay needs a report store: call AddMongoFeedbackStore, AddPostgresFeedbackStore or AddStore on the builder."),
            sp.GetServices<INotifier>(),
            sp.GetRequiredService<IFeedbackDispatcher>(),
            options,
            sp.GetService<IFileStore>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ILogger<FeedbackService>>()));
        return new FeedbackRelayBuilder(services);
    }
}
