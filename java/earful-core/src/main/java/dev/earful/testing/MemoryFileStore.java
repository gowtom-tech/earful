package dev.earful.testing;

import dev.earful.AcceptedFile;
import dev.earful.FileStore;
import dev.earful.StoredFile;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.jspecify.annotations.Nullable;

/**
 * Files in memory, under the contract's keys. {@link #files} is public so tests can look inside.
 */
public final class MemoryFileStore implements FileStore {
    /**
     * A stored file.
     *
     * @param contentType its media type
     * @param bytes its content
     */
    public record Stored(String contentType, byte[] bytes) {
        /** Equal when every component is, the bytes compared by content. */
        @Override
        public boolean equals(@Nullable Object other) {
            return other instanceof Stored o
                    && contentType.equals(o.contentType)
                    && Arrays.equals(bytes, o.bytes);
        }

        @Override
        public int hashCode() {
            return contentType.hashCode() * 31 + Arrays.hashCode(bytes);
        }

        /** The size of the bytes, not the bytes. */
        @Override
        public String toString() {
            return "Stored[contentType=" + contentType + ", bytes=" + bytes.length + " bytes]";
        }
    }

    /** Every stored file by key. */
    public final Map<String, Stored> files = new ConcurrentHashMap<>();

    @Override
    public List<StoredFile> save(UUID reportId, List<AcceptedFile> accepted) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public Optional<byte[]> read(String key) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public void delete(List<String> keys) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
