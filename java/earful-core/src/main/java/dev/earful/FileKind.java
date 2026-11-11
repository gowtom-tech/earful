package dev.earful;

/** The kinds of file a report may carry, decided only from their leading bytes. */
public enum FileKind {
    /** PNG picture. */
    PNG("image/png", "png"),
    /** JPEG picture. */
    JPEG("image/jpeg", "jpg"),
    /** GIF picture. */
    GIF("image/gif", "gif"),
    /** WebP picture. */
    WEBP("image/webp", "webp"),
    /** MP4 video. */
    MP4("video/mp4", "mp4"),
    /** WebM video. */
    WEBM("video/webm", "webm");

    private final String contentType;
    private final String extension;

    FileKind(String contentType, String extension) {
        this.contentType = contentType;
        this.extension = extension;
    }

    /** The media type it is stored and sent as. */
    public String contentType() {
        return contentType;
    }

    /** The extension of its stored name, without the dot. */
    public String extension() {
        return extension;
    }

    /** Whether it is a video (one per report). */
    public boolean isVideo() {
        return this == MP4 || this == WEBM;
    }
}
