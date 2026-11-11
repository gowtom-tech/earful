package dev.earful;

import java.util.Arrays;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * What a format parser found: the sanitized bytes, every declared size, the frame count, and
 * whether an MP4 has a timed-metadata track it could not neutralise.
 */
record Parsed(byte[] bytes, Sizes sizes, int frames, boolean metadataTrack) {
    /** Equal when every component is, the bytes compared by content. */
    @Override
    public boolean equals(@Nullable Object other) {
        return other instanceof Parsed o
                && frames == o.frames
                && metadataTrack == o.metadataTrack
                && sizes == o.sizes
                && Arrays.equals(bytes, o.bytes);
    }

    @Override
    public int hashCode() {
        return Objects.hash(sizes, frames, metadataTrack) * 31 + Arrays.hashCode(bytes);
    }

    /** The size of the bytes, not the bytes. */
    @Override
    public String toString() {
        return "Parsed[bytes="
                + bytes.length
                + " bytes, frames="
                + frames
                + ", metadataTrack="
                + metadataTrack
                + "]";
    }

    Parsed(byte[] bytes, Sizes sizes, int frames) {
        this(bytes, sizes, frames, false);
    }
}
