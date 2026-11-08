using System.Text.Json;

namespace Earful.Tests;

public class ContractDefaultsTests
{
    private static JsonElement Contract(string name)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "contract", name)))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return JsonDocument.Parse(File.ReadAllText(Path.Combine(dir.FullName, "contract", name))).RootElement;
    }

    [Fact]
    public void Limits_equal_contract_limits_json()
    {
        var json = Contract("limits.json");
        var limits = FeedbackLimits.Default;
        Assert.Equal(json.GetProperty("maxMessageLength").GetInt32(), limits.MaxMessageLength);
        Assert.Equal(json.GetProperty("maxEmailLength").GetInt32(), limits.MaxEmailLength);
        Assert.Equal(json.GetProperty("maxPageLength").GetInt32(), limits.MaxPageLength);
        Assert.Equal(json.GetProperty("maxFiles").GetInt32(), limits.MaxFiles);
        Assert.Equal(json.GetProperty("maxImageBytes").GetInt64(), limits.MaxImageBytes);
        Assert.Equal(json.GetProperty("maxVideoBytes").GetInt64(), limits.MaxVideoBytes);
        Assert.Equal(json.GetProperty("maxTotalFileBytes").GetInt64(), limits.MaxTotalFileBytes);
        Assert.Equal(json.GetProperty("maxRequestBytes").GetInt64(), limits.MaxRequestBytes);
        Assert.Equal(json.GetProperty("maxDimension").GetInt32(), limits.MaxDimension);
        Assert.Equal(json.GetProperty("maxPixels").GetInt64(), limits.MaxPixels);
        Assert.Equal(json.GetProperty("maxFrames").GetInt32(), limits.MaxFrames);
        Assert.Equal(json.GetProperty("maxAnimationPixels").GetInt64(), limits.MaxAnimationPixels);
        Assert.Equal(json.GetProperty("maxVideoSamples").GetInt64(), limits.MaxVideoSamples);
        Assert.Equal(json.GetProperty("categories").EnumerateArray().Select(c => c.GetString()!), limits.Categories);
        var known = new[] { "$comment", "maxMessageLength", "maxEmailLength", "maxPageLength", "maxFiles", "maxImageBytes", "maxVideoBytes", "maxTotalFileBytes", "maxRequestBytes", "maxDimension", "maxPixels", "maxFrames", "maxAnimationPixels", "maxVideoSamples", "categories" };
        Assert.Empty(json.EnumerateObject().Select(p => p.Name).Except(known));
    }

    [Fact]
    public void Messages_equal_contract_messages_json()
    {
        var json = Contract("messages.json").EnumerateObject()
            .Where(p => p.Name != "$comment")
            .ToDictionary(p => p.Name, p => p.Value.GetString());
        Assert.Equal(json.OrderBy(p => p.Key), FeedbackMessages.Defaults.OrderBy(p => p.Key).Select(p => KeyValuePair.Create(p.Key, (string?)p.Value)));
    }

    [Theory]
    [InlineData(3L * 1024 * 1024, "3")]
    [InlineData(9L * 1024 * 1024 + 512 * 1024, "9.5")]
    [InlineData(1_500_000L, "1.4")]
    public void FormatMB_rounds_to_one_decimal(long bytes, string expected) => Assert.Equal(expected, FeedbackLimits.FormatMB(bytes));

    [Fact]
    public void Format_fills_placeholders_and_leaves_unknown_ones()
    {
        Assert.Equal("Pictures can be up to 3 MB.", FeedbackMessages.Format(FeedbackMessages.Defaults[MessageKeys.FileImageTooLarge], FeedbackLimits.Default));
        Assert.Equal("Pictures and videos can be up to 10000 pixels on a side and 40 megapixels.",
            FeedbackMessages.Format(FeedbackMessages.Defaults[MessageKeys.FileDimensionsTooLarge], FeedbackLimits.Default));
        Assert.Contains("12.5 megapixels", FeedbackMessages.Format(FeedbackMessages.Defaults[MessageKeys.FileDimensionsTooLarge], FeedbackLimits.Default with { MaxPixels = 12_500_000 }), StringComparison.Ordinal);
        Assert.Equal("{nope} and 3", FeedbackMessages.Format("{nope} and {maxFiles}", FeedbackLimits.Default));
    }
}
