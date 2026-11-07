using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using MongoDB.Driver;

namespace Earful.Tests;

/// <summary>Index creation at startup is best effort: it never stops a host from starting.</summary>
public class MongoRegistrationTests
{
    [Fact]
    public async Task A_host_without_a_database_still_starts()
    {
        // e.g. the build-time OpenAPI generator, which starts the host with no configuration at all.
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddEarful().AddMongoFeedbackStore(_ => throw new InvalidOperationException("No connection string configured."));
        await using var provider = services.BuildServiceProvider();

        foreach (var hosted in provider.GetServices<IHostedService>().OfType<IHostedService>())
            if (hosted.GetType().Name == "MongoFeedbackIndexInitializer")
                await hosted.StartAsync(TestContext.Current.CancellationToken);
    }

    [Fact]
    public async Task The_store_is_only_built_when_first_used()
    {
        var built = 0;
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddEarful().AddMongoFeedbackStore(_ =>
        {
            built++;
            return new MongoClient("mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=50&connectTimeoutMS=50").GetDatabase("unused");
        });
        await using var provider = services.BuildServiceProvider();

        _ = provider.GetServices<IHostedService>().ToList();

        Assert.Equal(0, built);
    }
}
