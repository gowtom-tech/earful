package dev.earful.testing;

import dev.earful.AcceptedFile;
import dev.earful.FileStore;
import dev.earful.StoredFile;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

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
    public record Stored(String contentType, byte[] bytes) {}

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
