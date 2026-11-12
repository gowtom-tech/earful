package dev.earful;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * What is waiting for one publisher.
 *
 * @param pending not delivered yet (leased or waiting to retry included)
 * @param dead given up on, until re-driven
 * @param oldestPendingAt when the oldest pending delivery was written; null when none
 */
public record OutboxStats(long pending, long dead, @Nullable Instant oldestPendingAt) {}
