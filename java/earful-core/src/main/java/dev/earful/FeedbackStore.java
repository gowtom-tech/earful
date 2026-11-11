package dev.earful;

/** Where reports are kept. The one thing every server needs. */
@FunctionalInterface
public interface FeedbackStore {
    /** Stores a new report. Throws when it could not be stored: the request then answers 500. */
    void save(FeedbackReport report);
}
