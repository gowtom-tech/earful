using System.Diagnostics.CodeAnalysis;
using Earful.Amqp;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the AMQP 1.0 event publisher.</summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public static class AmqpEarfulBuilderExtensions
{
    /// <summary>Adds an AMQP 1.0 publisher (RabbitMQ 4, Azure Service Bus, ActiveMQ Artemis, Amazon MQ).</summary>
    public static EarfulBuilder AddAmqpPublisher(this EarfulBuilder builder, Action<AmqpPublisherOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new AmqpPublisherOptions();
        configure(options);
        return builder.AddEventPublisher(sp => new AmqpPublisher(options, sp.GetService<TimeProvider>()));
    }
}
