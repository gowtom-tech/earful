package dev.earful;

/** The keys of the validation messages ({@code contract/messages.json}). */
public final class MessageKeys {
    /** The message is empty. */
    public static final String MESSAGE_REQUIRED = "message.required";

    /** The message is too long. */
    public static final String MESSAGE_TOO_LONG = "message.tooLong";

    /** The reply address does not match the address rule. */
    public static final String CONTACT_EMAIL_INVALID = "contactEmail.invalid";

    /** More files than {@code maxFiles}. */
    public static final String FILES_TOO_MANY = "files.tooMany";

    /** All files together are over {@code maxTotalFileBytes}. */
    public static final String FILES_TOTAL_TOO_LARGE = "files.totalTooLarge";

    /** An empty file. */
    public static final String FILE_EMPTY = "file.empty";

    /** Not a kind of file Earful accepts. */
    public static final String FILE_UNSUPPORTED = "file.unsupported";

    /** A picture over {@code maxImageBytes}. */
    public static final String FILE_IMAGE_TOO_LARGE = "file.imageTooLarge";

    /** A video over {@code maxVideoBytes}. */
    public static final String FILE_VIDEO_TOO_LARGE = "file.videoTooLarge";

    /** A second video. */
    public static final String FILE_TOO_MANY_VIDEOS = "file.tooManyVideos";

    /** A video where the server refuses videos. */
    public static final String FILE_VIDEO_NOT_ALLOWED = "file.videoNotAllowed";

    /** A file the sanitizer cannot walk. */
    public static final String FILE_MALFORMED = "file.malformed";

    /** A video file without a video track. */
    public static final String FILE_NO_VIDEO = "file.noVideo";

    /** An MP4 whose timed-metadata samples cannot be safely zeroed. */
    public static final String FILE_METADATA_TRACK = "file.metadataTrack";

    /** Declared dimensions over the limits. */
    public static final String FILE_DIMENSIONS_TOO_LARGE = "file.dimensionsTooLarge";

    /** More animation frames than {@code maxFrames}. */
    public static final String FILE_TOO_MANY_FRAMES = "file.tooManyFrames";

    /** An animation over {@code maxAnimationPixels}. */
    public static final String FILE_ANIMATION_TOO_LARGE = "file.animationTooLarge";

    /** The body is over {@code maxRequestBytes}. */
    public static final String REQUEST_TOO_LARGE = "request.tooLarge";

    /** Neither multipart nor JSON. */
    public static final String REQUEST_UNSUPPORTED_MEDIA_TYPE = "request.unsupportedMediaType";

    /** A body that cannot be read. */
    public static final String REQUEST_MALFORMED = "request.malformed";

    /** Over the rate limit. */
    public static final String REQUEST_RATE_LIMITED = "request.rateLimited";

    /** A missing or refused human-check token. */
    public static final String CHALLENGE_FAILED = "challenge.failed";

    private MessageKeys() {}
}
