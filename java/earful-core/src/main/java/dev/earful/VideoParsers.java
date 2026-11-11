package dev.earful;

/**
 * The video parsers of the structural sanitizer: MP4 and WebM, as docs/contract.md ("Sanitizing")
 * describes them. Each returns the sanitized bytes, every declared size and the frame count (1), or
 * throws {@link MalformedFileException} or {@link NoVideoException}.
 */
final class VideoParsers {
    private VideoParsers() {}

    /**
     * @param allowMetadataTracks keep timed-metadata samples as they are instead of zeroing them
     * @param maxVideoSamples the most samples and chunks all tracks together may declare
     */
    static Parsed mp4(byte[] b, boolean allowMetadataTracks, long maxVideoSamples) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    static Parsed webm(byte[] b) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
