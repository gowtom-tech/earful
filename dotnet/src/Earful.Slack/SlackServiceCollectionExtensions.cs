using Earful;
using Earful.Slack;
using Microsoft.Extensions.Logging;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the Slack notifier.</summary>
public static class SlackEarfulBuilderExtensions
{
    /// <summary>Adds a Slack webhook notifier. Leave the URL unset to skip notifications (e.g. locally).</summary>
    public static EarfulBuilder AddSlackNotifier(this EarfulBuilder builder, Action<SlackNotifierOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new SlackNotifierOptions();
        configure(options);
        // RemoveAllLoggers: the webhook URL is the credential, and the default HttpClient logging
        // writes the full request URI, token included, into the host's logs.
        builder.Services.AddHttpClient(nameof(SlackNotifier), client => client.Timeout = options.Timeout)
            .RemoveAllLoggers();
        return builder.AddNotifier(sp => new SlackNotifier(
            sp.GetRequiredService<IHttpClientFactory>().CreateClient(nameof(SlackNotifier)),
            options,
            sp.GetService<ILogger<SlackNotifier>>()));
    }
}
