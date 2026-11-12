package dev.earful;

import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.OutboxStoreContract;

/** The in-memory store keeps the same outbox contract as the database stores. */
class MemoryOutboxStoreTest extends OutboxStoreContract {
    @Override
    protected OutboxStore createStore() {
        return new MemoryFeedbackStore();
    }
}
