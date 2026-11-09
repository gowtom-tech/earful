namespace Earful.IntegrationTests;

/// <summary>
/// Where the services are. Defaults match the docker commands in dotnet/README.md; CI overrides them
/// with environment variables. Missing services fail the tests: they are never skipped.
/// </summary>
internal static class Services
{
    public static string Postgres =>
        Environment.GetEnvironmentVariable("EARFUL_POSTGRES") ?? "Host=localhost;Port=54329;Username=postgres;Password=feedback;Database=feedback";

    public static string Mongo => Environment.GetEnvironmentVariable("EARFUL_MONGO") ?? "mongodb://localhost:27217";

    /// <summary>MongoDB 4.2: the wire version (8) Azure Cosmos DB for MongoDB speaks.</summary>
    public static string Mongo42 => Environment.GetEnvironmentVariable("EARFUL_MONGO42") ?? "mongodb://localhost:27242";

    /// <summary>Azurite's well-known development account, on a non-default port.</summary>
    public static string AzureBlob =>
        Environment.GetEnvironmentVariable("EARFUL_AZURE_BLOB")
        ?? "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;"
        + "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;"
        + "BlobEndpoint=http://127.0.0.1:10200/devstoreaccount1;";

    /// <summary>clamd from docker-compose.test.yml, on a non-default port.</summary>
    public static string ClamAvHost => Environment.GetEnvironmentVariable("EARFUL_CLAMAV_HOST") ?? "127.0.0.1";

    public static int ClamAvPort => int.Parse(Environment.GetEnvironmentVariable("EARFUL_CLAMAV_PORT") ?? "33310", System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>RabbitMQ 4 over AMQP 1.0, and its management API (docker-compose.test.yml).</summary>
    public static Uri RabbitMq => new(Environment.GetEnvironmentVariable("EARFUL_RABBITMQ_URL") ?? "amqp://earful:earful@127.0.0.1:56782");

    public static Uri RabbitMqManagement => new(Environment.GetEnvironmentVariable("EARFUL_RABBITMQ_MANAGEMENT_URL") ?? "http://earful:earful@127.0.0.1:15782");

    /// <summary>ActiveMQ Artemis over AMQP 1.0.</summary>
    public static Uri Artemis => new(Environment.GetEnvironmentVariable("EARFUL_ARTEMIS_URL") ?? "amqp://earful:earful@127.0.0.1:56792");

    /// <summary>The Azure Service Bus emulator; its queues are in docker/servicebus/Config.json.</summary>
    public static string ServiceBus =>
        Environment.GetEnvironmentVariable("EARFUL_SERVICEBUS_CONNECTION_STRING")
        ?? "Endpoint=sb://127.0.0.1:56802;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;";

    /// <summary>LocalStack, for SQS and SNS (any credentials; region us-east-1).</summary>
    public static string LocalStack => Environment.GetEnvironmentVariable("EARFUL_LOCALSTACK_ENDPOINT") ?? "http://127.0.0.1:4866";

    /// <summary>adobe/s3mock from docker-compose.test.yml (any credentials; path-style).</summary>
    public static string S3 => Environment.GetEnvironmentVariable("EARFUL_S3_ENDPOINT") ?? "http://127.0.0.1:9200";

    /// <summary>A name no other run uses.</summary>
    public static string Unique(string prefix) => $"{prefix}{Guid.NewGuid():N}"[..Math.Min(prefix.Length + 12, 40)];

    public static FeedbackReport Report(string? reporterId = null, string status = FeedbackStatus.New, DateTimeOffset? at = null)
    {
        var id = Guid.NewGuid();
        return new FeedbackReport
        {
            Id = id,
            Category = "bug",
            Message = "It broke",
            ContactEmail = "me@example.com",
            Page = "/checkout",
            ReporterId = reporterId,
            UserAgent = "Test/1.0",
            Files = [new StoredFile($"{id}/1.png", "image/png", 64)],
            Status = status,
            // Database timestamps keep microseconds at most.
            CreatedAt = DateTimeOffset.FromUnixTimeMilliseconds((at ?? DateTimeOffset.UtcNow).ToUnixTimeMilliseconds()),
        };
    }
}
