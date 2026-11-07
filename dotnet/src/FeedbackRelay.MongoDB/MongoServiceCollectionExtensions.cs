using FeedbackRelay;
using FeedbackRelay.MongoDB;
using Microsoft.Extensions.Logging;
using MongoDB.Driver;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the MongoDB store.</summary>
public static class MongoFeedbackRelayBuilderExtensions
{
    /// <summary>Stores reports in MongoDB or Cosmos DB for MongoDB, in <paramref name="database"/>'s database.</summary>
    public static FeedbackRelayBuilder AddMongoFeedbackStore(
        this FeedbackRelayBuilder builder, Func<IServiceProvider, IMongoDatabase> database, Action<MongoFeedbackStoreOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(database);
        var options = new MongoFeedbackStoreOptions();
        configure?.Invoke(options);
        builder.AddStore(sp => new MongoFeedbackStore(database(sp), options));
        builder.Services.AddHostedService(sp => new MongoFeedbackIndexInitializer(
            sp.GetRequiredService<MongoFeedbackStore>(), sp.GetService<ILogger<MongoFeedbackIndexInitializer>>()));
        return builder;
    }
}
