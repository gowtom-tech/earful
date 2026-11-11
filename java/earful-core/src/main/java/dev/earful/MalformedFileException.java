package dev.earful;

/** A file the sanitizer cannot walk: {@code file.malformed}. Thrown only inside the parsers. */
final class MalformedFileException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    MalformedFileException() {
        super(null, null, false, false); // no stack trace: refusing a file is routine, and cheap
    }
}
