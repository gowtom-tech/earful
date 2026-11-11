package dev.earful;

import org.jspecify.annotations.Nullable;

/** A virus scanner. An infected file, or one it cannot scan, is withheld. */
public interface FileScanner {
    /** A short name for logs. */
    String name();

    /** Scans one file. */
    Verdict scan(AcceptedFile file) throws Exception;

    /** What a scan found. */
    enum Status {
        /** Nothing found. */
        CLEAN,
        /** Malware found. */
        INFECTED,
        /** It could not scan the file. */
        ERROR
    }

    /**
     * A scan's result.
     *
     * @param status what it found
     * @param detail e.g. the signature name
     */
    record Verdict(Status status, @Nullable String detail) {
        /** Nothing found. */
        public static final Verdict CLEAN = new Verdict(Status.CLEAN, null);
    }
}
