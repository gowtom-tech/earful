package dev.earful;

/** A video file without a video track: {@code file.noVideo}. Thrown only inside the parsers. */
final class NoVideoException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    NoVideoException() {
        super(null, null, false, false);
    }
}
