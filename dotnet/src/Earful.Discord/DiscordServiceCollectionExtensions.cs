using Earful;
using Earful.Discord;
using Microsoft.Extensions.Logging;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the Discord notifier.</summary>
public static class DiscordEarfulBuilderExtensions
{
    /// <summary>Adds a Discord webhook notifier. Leave the URL unset to skip notifications (e.g. locally).</summary>
    public static EarfulBuilder AddDiscordNotifier(this EarfulBuilder builder, Action<DiscordNotifierOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new DiscordNotifierOptions();
        configure(options);
        // RemoveAllLoggers: the webhook URL is the credential, and the default HttpClient logging
        // writes the full request URI, token included, into the host's logs.
        builder.Services.AddHttpClient(nameof(DiscordNotifier), client => client.Timeout = options.Timeout)
            .RemoveAllLoggers();
        return builder.AddNotifier(sp => new DiscordNotifier(
            sp.GetRequiredService<IHttpClientFactory>().CreateClient(nameof(DiscordNotifier)),
            options,
            sp.GetService<ILogger<DiscordNotifier>>()));
    }
}
