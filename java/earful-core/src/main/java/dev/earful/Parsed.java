package dev.earful;

/**
 * What a format parser found: the sanitized bytes, every declared size, the frame count, and
 * whether an MP4 has a timed-metadata track it could not neutralise.
 */
record Parsed(byte[] bytes, Sizes sizes, int frames, boolean metadataTrack) {
    Parsed(byte[] bytes, Sizes sizes, int frames) {
        this(bytes, sizes, frames, false);
    }
}
