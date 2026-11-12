package dev.earful.testing;

import dev.earful.OutboxEntry;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/** A delivery in the memory outbox, for tests to look at. Changed only by the store. */
public final class MemoryDelivery {
    final OutboxEntry entry;
    final long sequence;
    String state = "pending";
    int attempts;
    Instant nextAttemptAt;
    Instant lockedUntil = Instant.EPOCH;
    @Nullable String lease;
    @Nullable Instant deliveredAt;
    @Nullable String lastError;
    String payload;

    MemoryDelivery(OutboxEntry entry, long sequence) {
        this.entry = entry;
        this.sequence = sequence;
        this.nextAttemptAt = entry.createdAt();
        this.payload = entry.payload();
    }

    /** What was written (its payload as written; {@link #payload()} is the current one). */
    public OutboxEntry entry() {
        return entry;
    }

    /** "pending", "delivered" or "dead". */
    public String state() {
        return state;
    }

    /** Attempts so far. */
    public int attempts() {
        return attempts;
    }

    /** When it is next due. */
    public Instant nextAttemptAt() {
        return nextAttemptAt;
    }

    /** Leased until; the epoch when not leased. */
    public Instant lockedUntil() {
        return lockedUntil;
    }

    /** The token of the claim holding it, or null. */
    public @Nullable String lease() {
        return lease;
    }

    /** When it was delivered, or null. */
    public @Nullable Instant deliveredAt() {
        return deliveredAt;
    }

    /** The last failure, or null. */
    public @Nullable String lastError() {
        return lastError;
    }

    /** The serialized event (account deletion rewrites it). */
    public String payload() {
        return payload;
    }
}
