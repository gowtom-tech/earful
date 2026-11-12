package dev.earful.servlet;

/** The body went past maxRequestBytes while it was read: answered 413. */
final class BodyTooLargeException extends RuntimeException {
    private static final long serialVersionUID = 1L;

    BodyTooLargeException() {
        super("request body exceeded maxRequestBytes", null, false, false);
    }
}
