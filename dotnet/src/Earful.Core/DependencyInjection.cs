using System.Diagnostics.CodeAnalysis;
using Earful;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.DependencyInjection;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Settings for <see cref="EarfulServiceCollectionExtensions.AddEarful"/>.</summary>
public sealed class EarfulOptions : FeedbackServiceOptions
{
    /// <summary>The in-process notification queue (the default dispatcher).</summary>
    public NotificationQueueOptions Queue { get; } = new();

    /// <summary>Requests per burst for the built-in rate limiter. Default 10. Set <see cref="RateLimitEnabled"/> false to turn it off.</summary>
    public double RateLimitCapacity { get; set; } = 10;

    /// <summary>Tokens refilled per second. Default 10 a minute.</summary>
    public double RateLimitRefillPerSecond { get; set; } = 10.0 / 60;

    /// <summary>Whether the built-in rate limiter runs. Default true.</summary>
    public bool RateLimitEnabled { get; set; } = true;

    /// <summary>Report events and their relay (used once a publisher is added with <c>AddEventPublisher</c>).</summary>
    [Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
    public EventOptions Events { get; } = new();
}

/// <summary>Chains adapter registrations: <c>services.AddEarful().AddMongoFeedbackStore(...)</c>.</summary>
/// <param name="Services">The service collection.</param>
public sealed record EarfulBuilder(IServiceCollection Services)
{
    /// <summary>Uses this report store.</summary>
    /// <remarks>
    /// When event publishers are added, <see cref="IFeedbackStore"/> and <see cref="ITriageStore"/>
    /// resolve to a wrapper that writes each report's events in the same write, so triage tools that
    /// take <see cref="ITriageStore"/> from the container send status-change events too.
    /// </remarks>
    public EarfulBuilder AddStore<TStore>(Func<IServiceProvider, TStore> factory)
        where TStore : class, IFeedbackStore
    {
        Services.AddSingleton(factory);
        Services.RemoveAll<EarfulStore>();
        Services.AddSingleton(sp => new EarfulStore(Wrap(sp, sp.GetRequiredService<TStore>())));
        Services.AddSingleton<IFeedbackStore>(sp => sp.GetRequiredService<EarfulStore>().Store);
        if (typeof(ITriageStore).IsAssignableFrom(typeof(TStore)))
            Services.AddSingleton(sp => (ITriageStore)sp.GetRequiredService<EarfulStore>().Store);
        return this;
    }

#pragma warning disable EARFUL001 // because: with no publishers this returns the store unchanged, so hosts that never opt in are unaffected
    private static IFeedbackStore Wrap(IServiceProvider sp, IFeedbackStore store) =>
        EventingStore.Wrap(store, [.. sp.GetServices<IEventPublisher>()], sp.GetRequiredService<EarfulOptions>().Events, sp.GetRequiredService<TimeProvider>());
#pragma warning restore EARFUL001

    /// <summary>
    /// Adds an event publisher (a webhook, a queue), and the background relay that sends events to
    /// it. Needs a store with an outbox and <c>EarfulOptions.Events.Source</c>; the host fails to
    /// start without them. Each publisher is independent and gets every event at least once.
    /// </summary>
    [Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
    public EarfulBuilder AddEventPublisher<TPublisher>(Func<IServiceProvider, TPublisher> factory)
        where TPublisher : class, IEventPublisher
    {
        // Registered as IEventPublisher only, so two publishers of the same class stay two.
        Services.AddSingleton<IEventPublisher>(factory);
        Services.TryAddSingleton(sp => new EventRelay(
            sp.GetService<IFeedbackStore>() ?? throw new InvalidOperationException(
                "Earful event publishers need a report store with an outbox: call AddMongoFeedbackStore, AddPostgresFeedbackStore or AddStore."),
            sp.GetServices<IEventPublisher>(),
            sp.GetRequiredService<EarfulOptions>().Events,
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ILogger<EventRelay>>()));
        // Registered once however many publishers there are (AddHostedService de-duplicates by type).
        Services.AddHostedService(sp => new EventRelayService(sp.GetRequiredService<EventRelay>(), sp.GetRequiredService<EarfulOptions>().Events, sp.GetRequiredService<TimeProvider>()));
        return this;
    }


    /// <summary>Uses this file store.</summary>
    public EarfulBuilder AddFileStore<TFiles>(Func<IServiceProvider, TFiles> factory)
        where TFiles : class, IFileStore
    {
        Services.AddSingleton(factory);
        Services.AddSingleton<IFileStore>(sp => sp.GetRequiredService<TFiles>());
        return this;
    }

    /// <summary>Adds a notifier (each one is independent).</summary>
    public EarfulBuilder AddNotifier<TNotifier>(Func<IServiceProvider, TNotifier> factory)
        where TNotifier : class, INotifier
    {
        Services.AddSingleton(factory);
        Services.AddSingleton<INotifier>(sp => sp.GetRequiredService<TNotifier>());
        return this;
    }

    /// <summary>Adds an attachment sanitizer, run after the structural one in the order added (e.g. a re-encoder).</summary>
    [Experimental(EarfulDiagnostics.ExperimentalAttachments)]
    public EarfulBuilder AddFileSanitizer<TSanitizer>(Func<IServiceProvider, TSanitizer> factory)
        where TSanitizer : class, IFileSanitizer
    {
        Services.AddSingleton(factory);
        Services.AddSingleton<IFileSanitizer>(sp => sp.GetRequiredService<TSanitizer>());
        return this;
    }

    /// <summary>Scans every attachment with this scanner (e.g. ClamAV); infected or unscannable files are withheld.</summary>
    [Experimental(EarfulDiagnostics.ExperimentalAttachments)]
    public EarfulBuilder UseFileScanner<TScanner>(Func<IServiceProvider, TScanner> factory)
        where TScanner : class, IFileScanner
    {
        Services.RemoveAll<IFileScanner>();
        Services.AddSingleton(factory);
        Services.AddSingleton<IFileScanner>(sp => sp.GetRequiredService<TScanner>());
        return this;
    }

    /// <summary>Replaces the dispatcher, e.g. with <see cref="InlineDispatcher"/>.</summary>
    public EarfulBuilder UseDispatcher(IFeedbackDispatcher dispatcher)
    {
        Services.RemoveAll<IFeedbackDispatcher>();
        Services.AddSingleton(dispatcher);
        return this;
    }

    /// <summary>Replaces the rate limiter, e.g. with one backed by Redis.</summary>
    public EarfulBuilder UseRateLimiter(IFeedbackRateLimiter limiter)
    {
        Services.RemoveAll<IFeedbackRateLimiter>();
        Services.AddSingleton(limiter);
        return this;
    }

    /// <summary>Sets the human-challenge verifier (e.g. Cloudflare Turnstile).</summary>
    public EarfulBuilder UseChallengeVerifier<TVerifier>(Func<IServiceProvider, TVerifier> factory) where TVerifier : class, IFeedbackChallengeVerifier
    {
        Services.AddSingleton(factory);
        Services.AddSingleton<IFeedbackChallengeVerifier>(sp => sp.GetRequiredService<TVerifier>());
        return this;
    }
}

/// <summary>The report store the container hands out (wrapped for events when there are publishers).</summary>
internal sealed record EarfulStore(IFeedbackStore Store);

/// <summary>Registers Earful.</summary>
public static class EarfulServiceCollectionExtensions
{
    /// <summary>
    /// Registers the <see cref="FeedbackService"/>, the in-process notification queue and its worker,
    /// and the rate limiter. Add a store (required), a file store and notifiers with the returned builder.
    /// </summary>
    public static EarfulBuilder AddEarful(this IServiceCollection services, Action<EarfulOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        var options = new EarfulOptions();
        configure?.Invoke(options);
        services.AddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(sp => new NotificationQueue(options.Queue, sp.GetService<ILogger<NotificationQueue>>()));
        services.TryAddSingleton<IFeedbackDispatcher>(sp => sp.GetRequiredService<NotificationQueue>());
        services.AddHostedService<NotificationQueueWorker>();
        services.TryAddSingleton<IFeedbackRateLimiter>(sp =>
            new TokenBucketRateLimiter(options.RateLimitCapacity, options.RateLimitRefillPerSecond, timeProvider: sp.GetRequiredService<TimeProvider>()));

        services.TryAddSingleton(sp =>
        {
            options.Challenge ??= sp.GetService<IFeedbackChallengeVerifier>();
            return new FeedbackService(
                sp.GetService<IFeedbackStore>() ?? throw new InvalidOperationException(
                    "Earful needs a report store: call AddMongoFeedbackStore, AddPostgresFeedbackStore or AddStore on the builder."),
                sp.GetServices<INotifier>(),
                sp.GetRequiredService<IFeedbackDispatcher>(),
                options,
                sp.GetService<IFileStore>(),
                sp.GetRequiredService<TimeProvider>(),
                sp.GetService<ILogger<FeedbackService>>(),
#pragma warning disable EARFUL001 // because: registering the experimental sanitizers and scanner is this method's job
                sp.GetServices<IFileSanitizer>(),
                sp.GetService<IFileScanner>());
#pragma warning restore EARFUL001
        });
        return new EarfulBuilder(services);
    }

    /// <summary>
    /// Adds Cloudflare Turnstile challenge verification.
    /// </summary>
    /// <param name="builder">The Earful builder.</param>
    /// <param name="configure">Sets the secret key and, optionally, the hostnames tokens must come from.</param>
    /// <returns>The builder for chaining.</returns>
    public static EarfulBuilder AddTurnstile(this EarfulBuilder builder, Action<TurnstileOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new TurnstileOptions();
        configure(options);
        // One HttpClient for the verifier's lifetime (a singleton), as HttpClient is meant to be used.
        return builder.UseChallengeVerifier(_ => new TurnstileChallengeVerifier(new HttpClient(), options));
    }
}
