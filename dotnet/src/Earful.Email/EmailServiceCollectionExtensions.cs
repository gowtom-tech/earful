using Earful;
using Earful.Email;
using Microsoft.Extensions.Logging;

namespace Microsoft.Extensions.DependencyInjection;

/// <summary>Registers the email notifier.</summary>
public static class EmailEarfulBuilderExtensions
{
    /// <summary>Adds an email notifier. The <c>Send</c> function is the only transport: bring your own SMTP, SES, Resend...</summary>
    public static EarfulBuilder AddEmailNotifier(this EarfulBuilder builder, Action<EmailNotifierOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new EmailNotifierOptions();
        configure(options);
        return builder.AddNotifier(sp => new EmailNotifier(options, sp.GetService<ILogger<EmailNotifier>>()));
    }
}
