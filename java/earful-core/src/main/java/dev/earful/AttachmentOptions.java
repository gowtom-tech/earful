package dev.earful;

import java.time.Duration;

/**
 * How attachments are checked. The {@code dangerously*} switches turn off protections; see
 * docs/attachment-security.md before using any of them.
 *
 * @param allowVideo accept one video per report
 * @param dangerouslyKeepOriginalFiles store and send files exactly as uploaded (EXIF, GPS,
 *     polyglots)
 * @param dangerouslySkipDimensionLimits accept files declaring huge dimensions or frame counts
 * @param dangerouslyFailOpenOnScanError keep files the scanner could not scan (never infected)
 * @param dangerouslyAllowMetadataTracks keep the samples of MP4 timed-metadata tracks (GPS,
 *     sensors)
 * @param scanTimeout how long one file's scan may take; past it the scan counts as an error
 *     (withheld, unless failing open). 30 seconds by default, as in TypeScript and .NET.
 */
public record AttachmentOptions(
        boolean allowVideo,
        boolean dangerouslyKeepOriginalFiles,
        boolean dangerouslySkipDimensionLimits,
        boolean dangerouslyFailOpenOnScanError,
        boolean dangerouslyAllowMetadataTracks,
        Duration scanTimeout) {
    /** The scan timeout unless one is given. */
    public static final Duration DEFAULT_SCAN_TIMEOUT = Duration.ofSeconds(30);

    /** Videos allowed, every protection on. */
    public static final AttachmentOptions DEFAULT =
            new AttachmentOptions(true, false, false, false, false);

    /** Checks the timeout. */
    public AttachmentOptions {
        if (scanTimeout.isNegative() || scanTimeout.isZero()) {
            throw new IllegalArgumentException("scanTimeout must be positive");
        }
    }

    /** The switches with the default scan timeout. */
    public AttachmentOptions(
            boolean allowVideo,
            boolean dangerouslyKeepOriginalFiles,
            boolean dangerouslySkipDimensionLimits,
            boolean dangerouslyFailOpenOnScanError,
            boolean dangerouslyAllowMetadataTracks) {
        this(
                allowVideo,
                dangerouslyKeepOriginalFiles,
                dangerouslySkipDimensionLimits,
                dangerouslyFailOpenOnScanError,
                dangerouslyAllowMetadataTracks,
                DEFAULT_SCAN_TIMEOUT);
    }

    /** These options with another scan timeout. */
    public AttachmentOptions withScanTimeout(Duration timeout) {
        return new AttachmentOptions(
                allowVideo,
                dangerouslyKeepOriginalFiles,
                dangerouslySkipDimensionLimits,
                dangerouslyFailOpenOnScanError,
                dangerouslyAllowMetadataTracks,
                timeout);
    }
}
