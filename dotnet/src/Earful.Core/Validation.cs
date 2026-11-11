using System.Text.RegularExpressions;

namespace Earful;

/// <summary>A report as it arrived, before any checks.</summary>
public sealed record RawSubmission
{
    /// <summary>bug | idea | other (anything else becomes the last category).</summary>
    public string? Category { get; init; }

    /// <summary>Required.</summary>
    public string? Message { get; init; }

    /// <summary>Optional reply address.</summary>
    public string? ContactEmail { get; init; }

    /// <summary>The page path.</summary>
    public string? Page { get; init; }

    /// <summary>The <c>files</c> parts, in order.</summary>
    public IReadOnlyList<byte[]> Files { get; init; } = [];

    /// <summary>Honeypot field: non-empty means spam (not set by the client).</summary>
    public string? Website { get; init; }

    /// <summary>Human-check token (e.g. Cloudflare Turnstile), provided by the client.</summary>
    public string? ChallengeToken { get; init; }
}

/// <summary>A report that passed every check, normalised.</summary>
/// <param name="Category">An allowed category.</param>
/// <param name="Message">Trimmed message.</param>
/// <param name="ContactEmail">Trimmed address, or null.</param>
/// <param name="Page">Path only, or null.</param>
/// <param name="Files">Accepted files, in order.</param>
public sealed record ValidSubmission(string Category, string Message, string? ContactEmail, string? Page, IReadOnlyList<AcceptedFile> Files);

/// <summary>The outcome of <see cref="FeedbackValidator.Validate"/>.</summary>
/// <param name="Value">The normalised report when valid.</param>
/// <param name="Errors">Field key → messages, as in the problem details body (empty when valid).</param>
public sealed record ValidationOutcome(ValidSubmission? Value, IReadOnlyDictionary<string, string[]> Errors)
{
    /// <summary>Whether everything was valid.</summary>
    public bool IsValid => Value is not null;
}

/// <summary>The contract's validation rules.</summary>
public static partial class FeedbackValidator
{
    /// <summary>The reply-address rule, the same regular expression every implementation uses.</summary>
    [GeneratedRegex("""^[^\s@<>(),;:"\[\]\\]+@[^\s@<>(),;:"\[\]\\]+\.[^\s@<>(),;:"\[\]\\]+$""", RegexOptions.CultureInvariant)]
    public static partial Regex EmailPattern();

    /// <summary>The files that may be kept (none when anything was refused), and why the others were not.</summary>
    public static (IReadOnlyList<AcceptedFile> Accepted, Dictionary<string, string[]> Errors) ValidateFiles(
        IReadOnlyList<byte[]> files, FeedbackLimits? limits = null, IReadOnlyDictionary<string, string>? messages = null, AttachmentOptions? attachments = null)
    {
        ArgumentNullException.ThrowIfNull(files);
        limits ??= FeedbackLimits.Default;
        attachments ??= new AttachmentOptions();
        string Say(string key) => FeedbackMessages.Say(key, limits, messages);
        var errors = new Dictionary<string, string[]>(StringComparer.Ordinal);
        if (files.Count > limits.MaxFiles)
        {
            errors["files"] = [Say(MessageKeys.FilesTooMany)];
            return ([], errors);
        }

        var accepted = new List<AcceptedFile>(files.Count);
        var videos = 0;
        long total = 0;
        for (var index = 0; index < files.Count; index++)
        {
            var bytes = files[index];
            var key = $"files[{index}]";
            if (bytes.Length == 0)
            {
                errors[key] = [Say(MessageKeys.FileEmpty)];
                continue;
            }

            if (FileSniffer.Sniff(bytes) is not { } kind)
            {
                errors[key] = [Say(MessageKeys.FileUnsupported)];
                continue;
            }

            if (FileSniffer.IsVideo(kind))
            {
                if (!attachments.AllowVideo)
                {
                    errors[key] = [Say(MessageKeys.FileVideoNotAllowed)];
                    continue;
                }

                if (bytes.Length > limits.MaxVideoBytes)
                {
                    errors[key] = [Say(MessageKeys.FileVideoTooLarge)];
                    continue;
                }

                if (++videos > 1)
                {
                    errors[key] = [Say(MessageKeys.FileTooManyVideos)];
                    continue;
                }
            }
            else if (bytes.Length > limits.MaxImageBytes)
            {
                errors[key] = [Say(MessageKeys.FileImageTooLarge)];
                continue;
            }

            // Cut what follows the file's end, strip metadata, check the declared size: before anything decodes it.
            var structure = StructuralSanitizer.Sanitize(kind, bytes, limits, attachments.DangerouslySkipDimensionLimits, attachments.DangerouslyAllowMetadataTracks);
            if (structure.Error is { } problem)
            {
                errors[key] = [Say(problem)];
                continue;
            }

            total += bytes.Length;
            accepted.Add(new AcceptedFile(index, kind, attachments.DangerouslyKeepOriginalFiles ? bytes : structure.Bytes!));
        }

        if (errors.Count == 0 && total > limits.MaxTotalFileBytes)
        {
            errors["files"] = [Say(MessageKeys.FilesTotalTooLarge)];
        }

        return errors.Count == 0 ? (accepted, errors) : ([], errors);
    }

    /// <summary>A same-site path without query or fragment, cut to the limit, or null.</summary>
    public static string? NormalisePage(string? value, int maxLength = 200)
    {
        var raw = value?.Trim();
        if (string.IsNullOrEmpty(raw))
            return null;
        var cut = raw.IndexOfAny(['?', '#']);
        var path = cut >= 0 ? raw[..cut] : raw;
        if (!path.StartsWith('/') || path.StartsWith("//", StringComparison.Ordinal))
            return null;
        return path.Length > maxLength ? path[..maxLength] : path;
    }

    /// <summary>The category if allowed, else the last allowed one.</summary>
    public static string NormaliseCategory(string? value, IReadOnlyList<string>? categories = null)
    {
        categories ??= FeedbackLimits.Default.Categories;
        var fallback = categories.Count > 0 ? categories[^1] : "other";
        var raw = value?.Trim().ToLowerInvariant();
        return !string.IsNullOrEmpty(raw) && categories.Contains(raw) ? raw : fallback;
    }

    /// <summary>Checks text and files together; nothing is accepted unless all of it is valid.</summary>
    public static ValidationOutcome Validate(RawSubmission raw, FeedbackLimits? limits = null, IReadOnlyDictionary<string, string>? messages = null, AttachmentOptions? attachments = null)
    {
        ArgumentNullException.ThrowIfNull(raw);
        limits ??= FeedbackLimits.Default;
        string Say(string key) => FeedbackMessages.Say(key, limits, messages);

        // File errors first, then text: the same key order as every other implementation.
        var (accepted, errors) = ValidateFiles(raw.Files, limits, messages, attachments);

        var message = raw.Message?.Trim();
        if (string.IsNullOrEmpty(message))
            errors["message"] = [Say(MessageKeys.MessageRequired)];
        else if (message.Length > limits.MaxMessageLength)
            errors["message"] = [Say(MessageKeys.MessageTooLong)];

        var email = string.IsNullOrWhiteSpace(raw.ContactEmail) ? null : raw.ContactEmail.Trim();
        if (email is not null && (email.Length > limits.MaxEmailLength || !EmailPattern().IsMatch(email)))
            errors["contactEmail"] = [Say(MessageKeys.ContactEmailInvalid)];

        if (errors.Count > 0)
            return new ValidationOutcome(null, errors);

        return new ValidationOutcome(
            new ValidSubmission(
                NormaliseCategory(raw.Category, limits.Categories),
                message!,
                email,
                NormalisePage(raw.Page, limits.MaxPageLength),
                accepted),
            errors);
    }
}
