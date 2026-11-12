package dev.earful;

/**
 * What one relay pass did for one publisher.
 *
 * @param claimed deliveries leased
 * @param delivered accepted by the target
 * @param failed failed, to be retried
 * @param dead given up on
 * @param released handed back unsent for the next claim: the relay was stopping, or the lease was
 *     too short to send another
 */
public record PublisherPass(int claimed, int delivered, int failed, int dead, int released) {}
