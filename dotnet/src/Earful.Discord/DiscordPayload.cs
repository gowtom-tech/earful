using System.Text.Json;
using System.Text.RegularExpressions;

namespace Earful.Discord;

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
        ArgumentNullException.ThrowIfNull(options);
        return Build(notification, options, options.MentionEveryone);
    }

    /// <summary>The body, with "@everyone" only when <paramref name="mentionEveryone"/> (a fallback after a lost upload must not ping twice).</summary>
    internal static string Build(FeedbackNotification notification, DiscordNotifierOptions options, bool mentionEveryone)
    {
        ArgumentNullException.ThrowIfNull(notification);
        ArgumentNullException.ThrowIfNull(options);
        var emoji = options.Emoji.TryGetValue(notification.Category, out var e) ? e + " " : "";
        var embed = new Dictionary<string, object>
        {
            ["title"] = Cap(emoji + notification.Title, TitleMax),
            ["description"] = Cap(EscapeMarkdown(notification.Message), DescriptionMax),
            ["color"] = options.Colors.TryGetValue(notification.Category, out var color) ? color : options.DefaultColor,
            ["fields"] = NotificationText.Fields(notification).Take(MaxFields).Select(f => new
            {
                name = Cap(Blank(f.Label), FieldNameMax),
                value = Cap(IsVisitorField(f.Label) ? EscapeMarkdown(Blank(f.Value)) : Blank(f.Value), FieldValueMax),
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
        if (mentionEveryone)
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

    /// <summary>Cut to max code units with an ellipsis, never between the two halves of a surrogate pair.</summary>
    private static string Cap(string? value, int max)
    {
        value ??= "";
        if (value.Length <= max) return value;
        var end = IsHighSurrogate(value, max - 2) ? max - 2 : max - 1;
        return string.Concat(value.AsSpan(0, end), "…");
    }

    private static bool IsHighSurrogate(string s, int index) => index >= 0 && char.IsHighSurrogate(s[index]);

    private static bool IsVisitorField(string label) => label is "Page" or "Reporter";

    /// <summary>Discord renders markdown inside embeds; a backslash before each character shows it inert.</summary>
    private static string EscapeMarkdown(string text) => MarkdownSyntax.Replace(text, "\\$0");

    private static readonly Regex MarkdownSyntax = new(@"[\\*_~`|>#\-\[\]()<]", RegexOptions.Compiled | RegexOptions.CultureInvariant);
}
