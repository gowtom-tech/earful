package dev.earful;

import java.util.List;
import java.util.Map;

/**
 * The startup errors for each dangerous setting: what it turns off, and what that risks. The same
 * text as {@code AttachmentWarnings} in Earful.Core.
 */
public final class AttachmentWarnings {
    /** Logged when {@link AttachmentOptions#dangerouslyKeepOriginalFiles} is on. */
    public static final String KEEP_ORIGINAL_FILES =
            "earful: DANGER dangerouslyKeepOriginalFiles is on. Attachments are stored and"
                    + " forwarded exactly as uploaded: EXIF and GPS location, XMP, comments and any"
                    + " payload appended after the picture (polyglots) reach your storage, your chat"
                    + " and everyone who opens them. See docs/attachment-security.md.";

    /** Logged when {@link AttachmentOptions#dangerouslySkipDimensionLimits} is on. */
    public static final String SKIP_DIMENSION_LIMITS =
            "earful: DANGER dangerouslySkipDimensionLimits is on. Pictures and videos declaring"
                    + " huge dimensions or thousands of frames are accepted, so a few kilobytes can"
                    + " make whatever decodes them (thumbnailers, chat clients, browsers) run out of"
                    + " memory. See docs/attachment-security.md.";

    /** Logged when {@link AttachmentOptions#dangerouslyAllowMetadataTracks} is on. */
    public static final String ALLOW_METADATA_TRACKS =
            "earful: DANGER dangerouslyAllowMetadataTracks is on. The samples of video"
                    + " timed-metadata tracks (GoPro GPMF, Android camm, QuickTime mebx) are kept"
                    + " instead of zeroed, so the GPS positions and sensor readings in them reach"
                    + " your storage and your chat. See docs/attachment-security.md.";

    /** Logged when {@link AttachmentOptions#dangerouslyFailOpenOnScanError} is on. */
    public static final String FAIL_OPEN_ON_SCAN_ERROR =
            "earful: DANGER dangerouslyFailOpenOnScanError is on. When the virus scanner fails or"
                    + " times out, files are stored and forwarded unscanned. See"
                    + " docs/attachment-security.md.";

    private AttachmentWarnings() {}

    /** Logs an error for each dangerous setting that is on. */
    static void log(AttachmentOptions options, System.Logger logger) {
        List<Map.Entry<Boolean, String>> settings =
                List.of(
                        Map.entry(options.dangerouslyKeepOriginalFiles(), KEEP_ORIGINAL_FILES),
                        Map.entry(options.dangerouslySkipDimensionLimits(), SKIP_DIMENSION_LIMITS),
                        Map.entry(
                                options.dangerouslyFailOpenOnScanError(), FAIL_OPEN_ON_SCAN_ERROR),
                        Map.entry(options.dangerouslyAllowMetadataTracks(), ALLOW_METADATA_TRACKS));
        for (Map.Entry<Boolean, String> setting : settings) {
            if (setting.getKey()) {
                logger.log(System.Logger.Level.ERROR, setting.getValue());
            }
        }
    }
}
