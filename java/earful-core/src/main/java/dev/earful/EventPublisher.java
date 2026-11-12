package dev.earful;

/**
 * Sends events somewhere durable (a webhook, a queue). Unlike a {@link Notifier} it <b>throws</b>
 * when the event was not accepted, so the relay retries it. Consumers get each event at least once
 * and must treat {@link OutboxEvent#id()} as an idempotency key (docs/events.md).
 */
public interface EventPublisher {
    /**
     * Stable: deliveries are recorded under it. Renaming a publisher strands its pending events.
     */
    String name();

    /** Carry the reply email in this publisher's events. False by default (docs/privacy.md). */
    default boolean includeContactEmail() {
        return false;
    }

    /**
     * Sends one event. The relay interrupts the calling thread when the publish timeout passes.
     *
     * @throws Exception when the target did not accept it
     */
    void publish(OutboxEvent event) throws Exception;
}
