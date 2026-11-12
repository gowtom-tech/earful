package dev.earful;

import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.TriageStoreContract;

/** The in-memory store keeps the same contract as the database stores. */
class MemoryFeedbackStoreTest extends TriageStoreContract {
    @Override
    protected TriageStore createStore() {
        return new MemoryFeedbackStore();
    }
}
