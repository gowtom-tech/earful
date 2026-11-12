package dev.earful.servlet;

/** A request body that cannot be read: answered 400 with {@code errors.request}. */
public final class MalformedRequestException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    /** With what was wrong, for logs (never shown to the visitor). */
    public MalformedRequestException(String message) {
        super(message);
    }
}
