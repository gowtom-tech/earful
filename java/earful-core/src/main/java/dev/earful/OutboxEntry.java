package dev.earful;

import java.time.Instant;
import java.util.UUID;

/**
 * One delivery to write: an event for one publisher.
 *
 * @param eventId the event id
 * @param publisher the publisher's name
 * @param type the event type
 * @param reportId the report
 * @param payload the serialized CloudEvent, kept byte for byte
 * @param createdAt when it was written
 */
public record OutboxEntry(
        String eventId,
        String publisher,
        String type,
        UUID reportId,
        String payload,
        Instant createdAt) {}
