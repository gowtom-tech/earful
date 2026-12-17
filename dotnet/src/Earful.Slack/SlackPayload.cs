using System.Text.Json;

namespace Earful.Slack;

/// <summary>
/// A notification as a Slack incoming-webhook body (Block Kit): a header, the visitor's message and
/// the shared fields, each capped at Slack's limits. Same JSON as <c>buildSlackPayload</c> in
/// <c>@earful-dev/slack</c>.
/// </summary>
public static class SlackPayload
{
    private const int HeaderMax = 150, MessageMax = 3000, FieldMax = 2000, MaxFields = 10;

    /// <summary>
    /// Slack treats <c>&lt;...&gt;</c> as links and mentions (<c>&lt;!channel&gt;</c>); escaping
    /// &amp;, &lt; and &gt; makes visitor text inert.
    /// </summary>
    public static string Escape(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        return text.Replace("&", "&amp;", StringComparison.Ordinal).Replace("<", "&lt;", StringComparison.Ordinal).Replace(">", "&gt;", StringComparison.Ordinal);
    }

    /// <summary>The JSON body. Files cannot ride along on a webhook, so the attachments field says so.</summary>
    public static string Build(FeedbackNotification notification)
    {
        ArgumentNullException.ThrowIfNull(notification);
        var shown = notification.Files.Count > 0
            ? notification with { FilesNote = $"{notification.Files.Count} not shown here (Slack webhooks cannot carry files)" }
            : notification;
        var body = new
        {
            text = Escape(notification.Title),
            blocks = new object[]
            {
                new { type = "header", text = new { type = "plain_text", text = Cap(notification.Title, HeaderMax) } },
                new { type = "section", text = new { type = "mrkdwn", text = Cap(Escape(notification.Message), MessageMax), verbatim = true } },
                new
                {
                    type = "section",
                    fields = NotificationText.Fields(shown).Take(MaxFields)
                        .Select(f => new { type = "mrkdwn", text = Cap($"*{f.Label}*\n{Escape(f.Value)}", FieldMax), verbatim = true })
                        .ToArray(),
                },
            },
        };
        return JsonSerializer.Serialize(body);
    }

    /// <summary>Cut to max code units with an ellipsis, never between the two halves of a surrogate pair.</summary>
    private static string Cap(string value, int max)
    {
        if (value.Length <= max) return value;
        var end = IsHighSurrogate(value, max - 2) ? max - 2 : max - 1;
        return value[..end] + "…";
    }

    private static bool IsHighSurrogate(string s, int index) => index >= 0 && char.IsHighSurrogate(s[index]);
}
