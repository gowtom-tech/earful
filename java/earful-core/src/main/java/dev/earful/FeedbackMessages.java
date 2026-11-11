package dev.earful;

import java.util.Map;

/** The default English messages ({@code contract/messages.json}) and their placeholders. */
public final class FeedbackMessages {
    /** Every message key to its default English text. */
    public static final Map<String, String> DEFAULTS = Map.of();

    private FeedbackMessages() {}

    /**
     * Fills {@code {name}} placeholders from the limits: maxMessageLength, maxFiles, maxImageMB,
     * maxVideoMB, maxTotalFileMB, maxRequestMB, maxDimension, maxMegapixels, maxFrames,
     * maxAnimationMegapixels. Unknown placeholders are left as they are.
     */
    public static String format(String template, FeedbackLimits limits) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** The message for a key: the override if there is one, else the default, filled. */
    public static String say(String key, FeedbackLimits limits, Map<String, String> overrides) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /**
     * Bytes as megabytes for people: {@code bytes / 1048576}, one decimal (halves up), ".0"
     * dropped.
     */
    public static String formatMB(long bytes) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    /** Pixels as megapixels: {@code pixels / 1000000}, one decimal (halves up), ".0" dropped. */
    public static String formatMegapixels(long pixels) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
