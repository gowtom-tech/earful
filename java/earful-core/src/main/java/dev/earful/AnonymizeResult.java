package dev.earful;

import java.util.List;

/**
 * What {@link TriageStore#anonymizeReporter} changed.
 *
 * @param reports how many reports were anonymised
 * @param fileKeys their file keys, for the host to delete from the file store
 */
public record AnonymizeResult(int reports, List<String> fileKeys) {
    /** Copies the keys. */
    public AnonymizeResult {
        fileKeys = List.copyOf(fileKeys);
    }
}
