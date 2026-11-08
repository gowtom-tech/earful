using System.Diagnostics.CodeAnalysis;
using Amazon.SimpleNotificationService;
using Amazon.SQS;
using Earful.Aws;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the AWS event publishers.</summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public static class AwsEarfulBuilderExtensions
{
    /// <summary>
    /// Adds an SQS publisher. Without <paramref name="client"/>, it uses an <see cref="AmazonSQSClient"/>
    /// built from the SDK's default credential and region chain (environment, profile, role).
    /// </summary>
    public static EarfulBuilder AddSqsPublisher(this EarfulBuilder builder, Action<SqsPublisherOptions> configure, Func<IServiceProvider, IAmazonSQS>? client = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new SqsPublisherOptions();
        configure(options);
        return builder.AddEventPublisher(sp => new SqsPublisher(client?.Invoke(sp) ?? new AmazonSQSClient(), options));
    }

    /// <summary>
    /// Adds an SNS publisher. Without <paramref name="client"/>, it uses an
    /// <see cref="AmazonSimpleNotificationServiceClient"/> from the SDK's default chain.
    /// </summary>
    public static EarfulBuilder AddSnsPublisher(
        this EarfulBuilder builder, Action<SnsPublisherOptions> configure, Func<IServiceProvider, IAmazonSimpleNotificationService>? client = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new SnsPublisherOptions();
        configure(options);
        return builder.AddEventPublisher(sp => new SnsPublisher(client?.Invoke(sp) ?? new AmazonSimpleNotificationServiceClient(), options));
    }
}
