namespace FeedbackRelay.IntegrationTests;

/// <summary>
/// Where the services are. Defaults match the docker commands in dotnet/README.md; CI overrides them
/// with environment variables. Missing services fail the tests: they are never skipped.
/// </summary>
internal static class Services
{
    public static string Postgres =>
        Environment.GetEnvironmentVariable("FEEDBACK_RELAY_POSTGRES") ?? "Host=localhost;Port=54329;Username=postgres;Password=feedback;Database=feedback";

    public static string Mongo => Environment.GetEnvironmentVariable("FEEDBACK_RELAY_MONGO") ?? "mongodb://localhost:27217";

    /// <summary>Azurite's well-known development account, on a non-default port.</summary>
    public static string AzureBlob =>
        Environment.GetEnvironmentVariable("FEEDBACK_RELAY_AZURE_BLOB")
        ?? "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;"
        + "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;"
        + "BlobEndpoint=http://127.0.0.1:10200/devstoreaccount1;";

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
