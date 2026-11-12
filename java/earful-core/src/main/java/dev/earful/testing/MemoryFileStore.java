package dev.earful.testing;

import dev.earful.AcceptedFile;
import dev.earful.FileStore;
import dev.earful.StoredFile;
import java.util.ArrayList;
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
        List<StoredFile> stored = new ArrayList<>(accepted.size());
        for (int i = 0; i < accepted.size(); i++) {
            AcceptedFile af = accepted.get(i);
            String key = String.format("%s/%d.%s", reportId.toString(), i + 1, af.extension());
            files.put(key, new Stored(af.contentType(), af.bytes()));
            stored.add(new StoredFile(key, af.contentType(), af.bytes().length));
        }
        return stored;
    }

    @Override
    public Optional<byte[]> read(String key) {
        Stored s = files.get(key);
        if (s == null) {
            return Optional.empty();
        }
        return Optional.of(s.bytes);
    }

    @Override
    public void delete(List<String> keys) {
        for (String key : keys) {
            files.remove(key);
        }
    }
}
