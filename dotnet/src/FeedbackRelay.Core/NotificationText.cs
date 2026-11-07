namespace FeedbackRelay;

/// <summary>
/// The facts every notifier shows besides the title and the message. Shared so that every chat and
/// language says the same thing. Never contains the reply email.
/// </summary>
public static class NotificationText
{
    /// <summary>Label/value pairs: Page, Reporter (if any), Reply possible, Ref, Attachments (if any).</summary>
    public static IReadOnlyList<(string Label, string Value)> Fields(FeedbackNotification notification)
    {
        ArgumentNullException.ThrowIfNull(notification);
        var fields = new List<(string, string)> { ("Page", notification.Page ?? "-") };
        if (!string.IsNullOrEmpty(notification.ReporterLabel))
            fields.Add(("Reporter", notification.ReporterLabel));
        fields.Add(("Reply possible", notification.ReplyPossible ? "yes, email stored" : "no email given"));
        fields.Add(("Ref", notification.ShortRef));
        if (!string.IsNullOrEmpty(notification.FilesNote))
            fields.Add(("Attachments", notification.FilesNote));
        return fields;
    }

    /// <summary>The whole notification as plain text: title, message, then one "Label: value" line per field.</summary>
    public static string Render(FeedbackNotification notification)
    {
        ArgumentNullException.ThrowIfNull(notification);
        var lines = Fields(notification).Select(f => $"{f.Label}: {f.Value}");
        return $"{notification.Title}\n\n{notification.Message}\n\n{string.Join('\n', lines)}";
    }
}
