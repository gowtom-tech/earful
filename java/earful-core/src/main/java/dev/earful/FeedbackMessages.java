package dev.earful;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** The default English messages ({@code contract/messages.json}) and their placeholders. */
public final class FeedbackMessages {
    /** Every message key to its default English text. */
    public static final Map<String, String> DEFAULTS =
            Map.ofEntries(
                    Map.entry(MessageKeys.MESSAGE_REQUIRED, "Please tell us what happened."),
                    Map.entry(
                            MessageKeys.MESSAGE_TOO_LONG,
                            "Please keep it under {maxMessageLength} characters."),
                    Map.entry(
                            MessageKeys.CONTACT_EMAIL_INVALID,
                            "That doesn't look like an email address."),
                    Map.entry(
                            MessageKeys.FILES_TOO_MANY, "Please attach at most {maxFiles} files."),
                    Map.entry(
                            MessageKeys.FILES_TOTAL_TOO_LARGE,
                            "Attachments can be up to {maxTotalFileMB} MB in total."),
                    Map.entry(MessageKeys.FILE_EMPTY, "That file is empty."),
                    Map.entry(
                            MessageKeys.FILE_UNSUPPORTED,
                            "Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached."),
                    Map.entry(
                            MessageKeys.FILE_IMAGE_TOO_LARGE,
                            "Pictures can be up to {maxImageMB} MB."),
                    Map.entry(
                            MessageKeys.FILE_VIDEO_TOO_LARGE,
                            "Videos can be up to {maxVideoMB} MB."),
                    Map.entry(MessageKeys.FILE_TOO_MANY_VIDEOS, "Only one video per report."),
                    Map.entry(
                            MessageKeys.FILE_VIDEO_NOT_ALLOWED,
                            "Only pictures (PNG, JPEG, WebP, GIF) can be attached."),
                    Map.entry(MessageKeys.FILE_MALFORMED, "That file is damaged or incomplete."),
                    Map.entry(
                            MessageKeys.FILE_NO_VIDEO,
                            "Only pictures and videos can be attached; this file has no video."),
                    Map.entry(
                            MessageKeys.FILE_METADATA_TRACK,
                            "This video has a location or sensor track that can't be removed. Please send a screen recording instead."),
                    Map.entry(
                            MessageKeys.FILE_DIMENSIONS_TOO_LARGE,
                            "Pictures and videos can be up to {maxDimension} pixels on a side and {maxMegapixels} megapixels."),
                    Map.entry(
                            MessageKeys.FILE_TOO_MANY_FRAMES,
                            "Animations can have up to {maxFrames} frames."),
                    Map.entry(
                            MessageKeys.FILE_ANIMATION_TOO_LARGE,
                            "Animations can be up to {maxAnimationMegapixels} megapixels across all their frames."),
                    Map.entry(MessageKeys.REQUEST_TOO_LARGE, "That report is too large to send."),
                    Map.entry(
                            MessageKeys.REQUEST_UNSUPPORTED_MEDIA_TYPE,
                            "Send the report as multipart/form-data or application/json."),
                    Map.entry(
                            MessageKeys.REQUEST_RATE_LIMITED,
                            "That's a lot of feedback in a short time. Please try again in a minute."),
                    Map.entry(MessageKeys.REQUEST_MALFORMED, "The report could not be read."),
                    Map.entry(
                            MessageKeys.CHALLENGE_FAILED,
                            "Please confirm you're a person and try again."));

    private static final Pattern PLACEHOLDER = Pattern.compile("\\{(\\w+)\\}");

    private FeedbackMessages() {}

    /** One decimal, halves up, a trailing ".0" dropped. */
    private static String oneDecimal(BigDecimal value) {
        BigDecimal rounded = value.setScale(1, RoundingMode.HALF_UP);
        return rounded.stripTrailingZeros().scale() <= 0
                ? rounded.setScale(0, RoundingMode.UNNECESSARY).toPlainString()
                : rounded.toPlainString();
    }

    /**
     * Fills {@code {name}} placeholders from the limits: maxMessageLength, maxFiles, maxImageMB,
     * maxVideoMB, maxTotalFileMB, maxRequestMB, maxDimension, maxMegapixels, maxFrames,
     * maxAnimationMegapixels. Unknown placeholders are left as they are.
     */
    public static String format(String template, FeedbackLimits limits) {
        Map<String, String> values =
                Map.of(
                        "maxMessageLength", Integer.toString(limits.maxMessageLength()),
                        "maxFiles", Integer.toString(limits.maxFiles()),
                        "maxImageMB", formatMB(limits.maxImageBytes()),
                        "maxVideoMB", formatMB(limits.maxVideoBytes()),
                        "maxTotalFileMB", formatMB(limits.maxTotalFileBytes()),
                        "maxRequestMB", formatMB(limits.maxRequestBytes()),
                        "maxDimension", Integer.toString(limits.maxDimension()),
                        "maxMegapixels", formatMegapixels(limits.maxPixels()),
                        "maxFrames", Integer.toString(limits.maxFrames()),
                        "maxAnimationMegapixels", formatMegapixels(limits.maxAnimationPixels()));
        return PLACEHOLDER
                .matcher(template)
                .replaceAll(
                        m -> Matcher.quoteReplacement(values.getOrDefault(m.group(1), m.group())));
    }

    /** The message for a key: the override if there is one, else the default, filled. */
    public static String say(String key, FeedbackLimits limits, Map<String, String> overrides) {
        String template = overrides.getOrDefault(key, DEFAULTS.get(key));
        if (template == null) {
            throw new IllegalArgumentException("Unknown message key: " + key);
        }
        return format(template, limits);
    }

    /**
     * Bytes as megabytes for people: {@code bytes / 1048576}, one decimal (halves up), ".0"
     * dropped.
     */
    public static String formatMB(long bytes) {
        return oneDecimal(BigDecimal.valueOf(bytes).divide(BigDecimal.valueOf(1024 * 1024)));
    }

    /** Pixels as megapixels: {@code pixels / 1000000}, one decimal (halves up), ".0" dropped. */
    public static String formatMegapixels(long pixels) {
        return oneDecimal(BigDecimal.valueOf(pixels).divide(BigDecimal.valueOf(1_000_000)));
    }
}
