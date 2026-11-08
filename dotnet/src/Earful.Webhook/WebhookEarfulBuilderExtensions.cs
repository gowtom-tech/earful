using System.Diagnostics.CodeAnalysis;
using Earful;
using Earful.Webhook;


namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Extension methods to register webhook publishers.</summary>
[Experimental(ExperimentalInfo.Id, UrlFormat = ExperimentalInfo.Url)]
public static class WebhookEarfulBuilderExtensions
{
    /// <summary>
    /// Adds a webhook publisher to the Earful pipeline.
    /// </summary>
    /// <param name="builder">The Earful builder.</param>
    /// <param name="configure">Configures <see cref="WebhookPublisherOptions"/>.</param>
    /// <returns>The builder for chaining.</returns>
    public static EarfulBuilder AddWebhookPublisher(
        this EarfulBuilder builder,
        Action<WebhookPublisherOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);

        var options = new WebhookPublisherOptions();
        configure(options);

        var name = $"earful-webhook:{options.Name}";

        builder.Services.AddHttpClient(name, client => client.Timeout = options.Timeout)
            .RemoveAllLoggers()
            .ConfigurePrimaryHttpMessageHandler(() =>
                new HttpClientHandler { AllowAutoRedirect = false });

        return builder.AddEventPublisher(sp => new WebhookPublisher(
            sp.GetRequiredService<IHttpClientFactory>().CreateClient(name),
            options,
            sp.GetService<TimeProvider>()));
    }
}
