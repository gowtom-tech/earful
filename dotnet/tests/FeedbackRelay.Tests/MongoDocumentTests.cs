using FeedbackRelay.MongoDB;

namespace FeedbackRelay.Tests;

public class MongoDocumentTests
{
    [Fact]
    public void Writes_the_shared_cross_language_shape_and_reads_it_back()
    {
        var report = new FeedbackReport
        {
            Id = Guid.Parse("3f2b8c1d-0000-4000-8000-000000000001"),
            Category = "bug",
            Message = "m",
            ContactEmail = "a@b.co",
            Files = [new StoredFile("3f2b8c1d-0000-4000-8000-000000000001/1.png", "image/png", 10)],
            CreatedAt = new DateTimeOffset(2026, 11, 7, 10, 0, 0, TimeSpan.Zero),
        };
        var document = MongoFeedbackStore.ToDocument(report);
        Assert.Equal("3f2b8c1d-0000-4000-8000-000000000001", document["_id"].AsString);
        Assert.Equal(
            ["_id", "category", "message", "contactEmail", "page", "reporterId", "userAgent", "files", "status", "createdAt", "resolvedAt", "resolution"],
            document.Names);
        Assert.Equal(["key", "contentType", "size"], document["files"][0].AsBsonDocument.Names);
        Assert.True(document["createdAt"].IsValidDateTime);
        Assert.Equal(report, MongoFeedbackStore.FromDocument(document) with { Files = report.Files });
        Assert.Equal(report.Files, MongoFeedbackStore.FromDocument(document).Files);
    }
}
