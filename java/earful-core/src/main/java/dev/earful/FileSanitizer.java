package dev.earful;

/** An extra sanitizer after the structural one, e.g. a re-encoder. A throw withholds the file. */
public interface FileSanitizer {
    /** A short name for logs. */
    String name();

    /** The file made safe. */
    AcceptedFile sanitize(AcceptedFile file, FeedbackLimits limits) throws Exception;
}
