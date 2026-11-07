using System.Text.Json;

namespace FeedbackRelay.Discord;

/// <summary>
/// A notification as a Discord webhook body: the optional fixed "@everyone" as the only plain
/// content, and one embed holding everything else, every part capped at Discord's limits.
/// </summary>
public static class DiscordPayload
{
    private const int TitleMax = 256, DescriptionMax = 4000, FieldNameMax = 256, FieldValueMax = 1024, MaxFields = 25, FooterMax = 2048;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    /// <summary>The JSON body (also the <c>payload_json</c> part of an upload).</summary>
    public static string Build(FeedbackNotification notification, DiscordNotifierOptions options)
    {
        ArgumentNullException.ThrowIfNull(notification);
        ArgumentNullException.ThrowIfNull(options);
        var emoji = options.Emoji.TryGetValue(notification.Category, out var e) ? e + " " : "";
        var embed = new Dictionary<string, object>
        {
            ["title"] = Cap(emoji + notification.Title, TitleMax),
            ["description"] = Cap(notification.Message, DescriptionMax),
            ["color"] = options.Colors.TryGetValue(notification.Category, out var color) ? color : options.DefaultColor,
            ["fields"] = NotificationText.Fields(notification).Take(MaxFields).Select(f => new
            {
                name = Cap(Blank(f.Label), FieldNameMax),
                value = Cap(Blank(f.Value), FieldValueMax),
                inline = true,
            }).ToArray(),
            ["timestamp"] = notification.CreatedAt.ToUniversalTime().ToString("O", System.Globalization.CultureInfo.InvariantCulture),
            ["footer"] = new { text = Cap("#" + notification.ShortRef, FooterMax) },
        };
        // The first picture shows inside the embed; every file is also listed under the post.
        if (notification.Files.FirstOrDefault(f => f.IsImage) is { } image)
            embed["image"] = new { url = "attachment://" + image.Name };

        // Discord acts on mentions in "content", never inside embeds. Content is only ever our fixed
        // "@everyone", and allowed_mentions is always explicit, so visitor text can never ping anyone.
        var body = new Dictionary<string, object>();
        if (options.MentionEveryone)
        {
            body["content"] = "@everyone";
            body["allowed_mentions"] = new { parse = new[] { "everyone" } };
        }
        else
        {
            body["allowed_mentions"] = new { parse = Array.Empty<string>() };
        }

        if (!string.IsNullOrWhiteSpace(options.Username))
            body["username"] = Cap(options.Username, 80);
        body["embeds"] = new[] { embed };
        if (notification.Files.Count > 0)
            body["attachments"] = notification.Files.Select((f, i) => new { id = i, filename = f.Name }).ToArray();

        return JsonSerializer.Serialize(body, Json);
    }

    private static string Blank(string? value) => string.IsNullOrWhiteSpace(value) ? "-" : value;

    private static string Cap(string? value, int max)
    {
        value ??= "";
        return value.Length <= max ? value : string.Concat(value.AsSpan(0, max - 1), "…");
    }
}
