package dev.earful;

/**
 * A delivery the relay has leased.
 *
 * @param entry what was written
 * @param attempts attempts so far, counting this one
 * @param lease this claim's lease token. Outcomes are recorded only under it, so a relay whose
 *     lease ran out cannot overwrite what the relay that claimed the delivery next is doing.
 */
public record ClaimedDelivery(OutboxEntry entry, int attempts, String lease) {}
