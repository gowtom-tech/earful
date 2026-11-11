using System.Globalization;
using System.Text.RegularExpressions;

namespace Earful;

/// <summary>The keys of the validation and request messages (contract/messages.json).</summary>
public static class MessageKeys
{
#pragma warning disable CS1591 // because: each constant is the key it names
    public const string MessageRequired = "message.required";
    public const string MessageTooLong = "message.tooLong";
    public const string ContactEmailInvalid = "contactEmail.invalid";
    public const string FilesTooMany = "files.tooMany";
    public const string FilesTotalTooLarge = "files.totalTooLarge";
    public const string FileEmpty = "file.empty";
    public const string FileUnsupported = "file.unsupported";
    public const string FileImageTooLarge = "file.imageTooLarge";
    public const string FileVideoTooLarge = "file.videoTooLarge";
    public const string FileTooManyVideos = "file.tooManyVideos";
    public const string FileVideoNotAllowed = "file.videoNotAllowed";
    public const string FileMalformed = "file.malformed";
    public const string FileNoVideo = "file.noVideo";
    public const string FileMetadataTrack = "file.metadataTrack";
    public const string FileAnimationTooLarge = "file.animationTooLarge";
    public const string FileDimensionsTooLarge = "file.dimensionsTooLarge";
    public const string FileTooManyFrames = "file.tooManyFrames";
    public const string RequestTooLarge = "request.tooLarge";
    public const string RequestUnsupportedMediaType = "request.unsupportedMediaType";
    public const string RequestMalformed = "request.malformed";
    public const string RequestRateLimited = "request.rateLimited";
    public const string ChallengeFailed = "challenge.failed";
#pragma warning restore CS1591
}

/// <summary>Contract v1 default messages, and how their {placeholders} are filled.</summary>
public static partial class FeedbackMessages
{
    /// <summary>The default English messages. Kept equal to contract/messages.json by a test.</summary>
    public static IReadOnlyDictionary<string, string> Defaults { get; } = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        [MessageKeys.MessageRequired] = "Please tell us what happened.",
        [MessageKeys.MessageTooLong] = "Please keep it under {maxMessageLength} characters.",
        [MessageKeys.ContactEmailInvalid] = "That doesn't look like an email address.",
        [MessageKeys.FilesTooMany] = "Please attach at most {maxFiles} files.",
        [MessageKeys.FilesTotalTooLarge] = "Attachments can be up to {maxTotalFileMB} MB in total.",
        [MessageKeys.FileEmpty] = "That file is empty.",
        [MessageKeys.FileUnsupported] = "Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached.",
        [MessageKeys.FileImageTooLarge] = "Pictures can be up to {maxImageMB} MB.",
        [MessageKeys.FileVideoTooLarge] = "Videos can be up to {maxVideoMB} MB.",
        [MessageKeys.FileTooManyVideos] = "Only one video per report.",
        [MessageKeys.FileVideoNotAllowed] = "Only pictures (PNG, JPEG, WebP, GIF) can be attached.",
        [MessageKeys.FileMalformed] = "That file is damaged or incomplete.",
        [MessageKeys.FileNoVideo] = "Only pictures and videos can be attached; this file has no video.",
        [MessageKeys.FileMetadataTrack] = "This video has a location or sensor track that can't be removed. Please send a screen recording instead.",
        [MessageKeys.FileDimensionsTooLarge] = "Pictures and videos can be up to {maxDimension} pixels on a side and {maxMegapixels} megapixels.",
        [MessageKeys.FileTooManyFrames] = "Animations can have up to {maxFrames} frames.",
        [MessageKeys.FileAnimationTooLarge] = "Animations can be up to {maxAnimationMegapixels} megapixels across all their frames.",
        [MessageKeys.RequestTooLarge] = "That report is too large to send.",
        [MessageKeys.RequestUnsupportedMediaType] = "Send the report as multipart/form-data or application/json.",
        [MessageKeys.RequestMalformed] = "The report could not be read.",
        [MessageKeys.RequestRateLimited] = "That's a lot of feedback in a short time. Please try again in a minute.",
        [MessageKeys.ChallengeFailed] = "Please confirm you're a person and try again.",
    };

    /// <summary>A template with its {placeholders} filled from the limits in force; unknown ones are left alone.</summary>
    public static string Format(string template, FeedbackLimits limits)
    {
        ArgumentNullException.ThrowIfNull(template);
        ArgumentNullException.ThrowIfNull(limits);
        return Placeholder().Replace(template, match => match.Groups[1].Value switch
        {
            "maxMessageLength" => limits.MaxMessageLength.ToString(CultureInfo.InvariantCulture),
            "maxEmailLength" => limits.MaxEmailLength.ToString(CultureInfo.InvariantCulture),
            "maxFiles" => limits.MaxFiles.ToString(CultureInfo.InvariantCulture),
            "maxImageMB" => FeedbackLimits.FormatMB(limits.MaxImageBytes),
            "maxVideoMB" => FeedbackLimits.FormatMB(limits.MaxVideoBytes),
            "maxTotalFileMB" => FeedbackLimits.FormatMB(limits.MaxTotalFileBytes),
            "maxRequestMB" => FeedbackLimits.FormatMB(limits.MaxRequestBytes),
            "maxDimension" => limits.MaxDimension.ToString(CultureInfo.InvariantCulture),
            "maxMegapixels" => FeedbackLimits.FormatMegapixels(limits.MaxPixels),
            "maxFrames" => limits.MaxFrames.ToString(CultureInfo.InvariantCulture),
            "maxAnimationMegapixels" => FeedbackLimits.FormatMegapixels(limits.MaxAnimationPixels),
            _ => match.Value,
        });
    }

    /// <summary>Resolves a message by key: an override if the host gave one, else the default, filled in.</summary>
    public static string Say(string key, FeedbackLimits limits, IReadOnlyDictionary<string, string>? overrides = null)
    {
        var template = overrides is not null && overrides.TryGetValue(key, out var custom) ? custom : Defaults[key];
        return Format(template, limits);
    }

    [GeneratedRegex(@"\{(\w+)\}")]
    private static partial Regex Placeholder();
}
