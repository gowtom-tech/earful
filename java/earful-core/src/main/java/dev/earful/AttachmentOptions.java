package dev.earful;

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
 */
public record AttachmentOptions(
        boolean allowVideo,
        boolean dangerouslyKeepOriginalFiles,
        boolean dangerouslySkipDimensionLimits,
        boolean dangerouslyFailOpenOnScanError,
        boolean dangerouslyAllowMetadataTracks) {
    /** Videos allowed, every protection on. */
    public static final AttachmentOptions DEFAULT =
            new AttachmentOptions(true, false, false, false, false);
}
