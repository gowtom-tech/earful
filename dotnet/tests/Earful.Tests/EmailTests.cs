using Earful.Email;
using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;

namespace Earful.Tests;

/// <summary>The email notifier, as packages/email/test/email.test.ts checks it in TypeScript.</summary>
public class EmailTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static FeedbackNotification Notification() => new()
    {
        ReportId = Guid.Parse("3f2b8c1d-0000-4000-8000-000000000001"),
        Title = "Acme feedback: idea",
        Category = "idea",
        Message = "Dark mode",
        ReplyPossible = true,
        CreatedAt = DateTimeOffset.UnixEpoch,
        Files = [new NotificationFile("1.png", "image/png", [1, 2], true)],
        FilesNote = "1 picture",
    };

    private static (EmailNotifier Notifier, List<FeedbackEmail> Sent) Make(Action<EmailNotifierOptions>? configure = null)
    {
        var sent = new List<FeedbackEmail>();
        var options = new EmailNotifierOptions
        {
            From = "earful@example.com",
            Send = (email, _) =>
            {
                sent.Add(email);
                return Task.CompletedTask;
            },
        };
        options.To.Add("team@example.com");
        configure?.Invoke(options);
        return (new EmailNotifier(options), sent);
    }

    [Fact]
    public async Task Sends_the_text_and_the_files()
    {
        var (notifier, sent) = Make();
        await notifier.NotifyAsync(Notification(), Ct);
        var email = Assert.Single(sent);
        Assert.Equal(["team@example.com"], email.To);
        Assert.Equal("earful@example.com", email.From);
        Assert.Equal("Acme feedback: idea (#3f2b8c1d)", email.Subject);
        Assert.Equal(NotificationText.Render(Notification()), email.Text);
        Assert.Contains("Reply possible: yes, email stored", email.Text, StringComparison.Ordinal);
        var attachment = Assert.Single(email.Attachments);
        Assert.Equal(("1.png", "image/png"), (attachment.FileName, attachment.ContentType));
        Assert.Equal(new byte[] { 1, 2 }, attachment.Content);
    }

    [Fact]
    public async Task Can_leave_the_files_out()
    {
        var (notifier, sent) = Make(o => o.AttachFiles = false);
        await notifier.NotifyAsync(Notification(), Ct);
        var email = Assert.Single(sent);
        Assert.Empty(email.Attachments);
        Assert.Contains("Attachments: 1 stored, not attached", email.Text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Keeps_the_files_note_when_there_is_nothing_to_leave_out()
    {
        var (notifier, sent) = Make(o => o.AttachFiles = false);
        await notifier.NotifyAsync(Notification() with { Files = [], FilesNote = "1 file could not be read" }, Ct);
        Assert.Contains("Attachments: 1 file could not be read", Assert.Single(sent).Text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Passes_the_callers_token_to_send()
    {
        CancellationToken seen = default;
        var (notifier, _) = Make(o => o.Send = (_, token) =>
        {
            seen = token;
            return Task.CompletedTask;
        });
        using var cts = new CancellationTokenSource();
        await notifier.NotifyAsync(Notification(), cts.Token);
        Assert.Equal(cts.Token, seen);
    }

    [Fact]
    public async Task Never_throws()
    {
        var (notifier, _) = Make(o => o.Send = (_, _) => throw new InvalidOperationException("smtp down"));
        await notifier.NotifyAsync(Notification(), Ct);
        var (failing, _) = Make(o => o.Send = (_, _) => Task.FromException(new InvalidOperationException("smtp down")));
        await failing.NotifyAsync(Notification(), Ct);
    }

    [Fact]
    public void Needs_a_recipient_and_a_sender()
    {
        Assert.Throws<ArgumentException>(() => Make(o => o.To.Clear()));
        Assert.Throws<ArgumentException>(() => Make(o => o.Send = null));
    }

    [Fact]
    public void Is_named_email() => Assert.Equal("email", Make().Notifier.Name);

    [Fact]
    public async Task Registers_a_notifier()
    {
        var sent = new List<FeedbackEmail>();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddEarful().AddStore(_ => new MemoryFeedbackStore()).AddEmailNotifier(o =>
        {
            o.To.Add("team@example.com");
            o.Send = (email, _) =>
            {
                sent.Add(email);
                return Task.CompletedTask;
            };
        });
        await using var provider = services.BuildServiceProvider();

        var notifier = Assert.Single(provider.GetServices<INotifier>(), n => n.Name == "email");
        await notifier.NotifyAsync(Notification(), Ct);
        Assert.Single(sent);
    }
}
