using FeedbackRelay;
using FeedbackRelay.Discord;
using Microsoft.Extensions.Logging;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the Discord notifier.</summary>
public static class DiscordFeedbackRelayBuilderExtensions
{
    /// <summary>Adds a Discord webhook notifier. Leave the URL unset to skip notifications (e.g. locally).</summary>
    public static FeedbackRelayBuilder AddDiscordNotifier(this FeedbackRelayBuilder builder, Action<DiscordNotifierOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new DiscordNotifierOptions();
        configure(options);
        builder.Services.AddHttpClient(nameof(DiscordNotifier), client => client.Timeout = TimeSpan.FromSeconds(30));
        return builder.AddNotifier(sp => new DiscordNotifier(
            sp.GetRequiredService<IHttpClientFactory>().CreateClient(nameof(DiscordNotifier)),
            options,
            sp.GetService<ILogger<DiscordNotifier>>()));
    }
}
