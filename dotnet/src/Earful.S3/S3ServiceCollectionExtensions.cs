using Amazon.S3;
using Earful;
using Earful.S3;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers <see cref="S3FileStore"/>.</summary>
public static class S3EarfulBuilderExtensions
{
    /// <summary>Keeps screenshots and recordings in an S3-compatible bucket.</summary>
    public static EarfulBuilder AddS3FileStore(this EarfulBuilder builder, Func<IServiceProvider, IAmazonS3> s3, Action<S3FileStoreOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(s3);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new S3FileStoreOptions();
        configure(options);
        return builder.AddFileStore(sp => new S3FileStore(s3(sp), options));
    }
}
