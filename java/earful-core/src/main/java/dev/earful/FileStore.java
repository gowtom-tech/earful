package dev.earful;

import java.util.List;
import java.util.Optional;
import java.util.UUID;

/** Where attachments are kept, in private storage, under Earful's own names. */
@FunctionalInterface
public interface FileStore {
    /** Stores a report's files as {@code {reportId}/{n}.{ext}}, n counting from 1. */
    List<StoredFile> save(UUID reportId, List<AcceptedFile> files);

    /** Reads a stored file back (the triage API serves it); empty when there is none. */
    default Optional<byte[]> read(String key) {
        throw new UnsupportedOperationException(
                getClass().getSimpleName() + " cannot read files back.");
    }

    /** Deletes stored files; keys that do not exist are ignored. */
    default void delete(List<String> keys) {
        throw new UnsupportedOperationException(
                getClass().getSimpleName() + " cannot delete files.");
    }
}
