package dev.earful;

import java.util.UUID;

/**
 * An event on its way to one publisher.
 *
 * @param id the stable idempotency key, {@code {reportId}:{type}:{sequence}}
 * @param type the CloudEvents type
 * @param reportId the report (the CloudEvents subject)
 * @param json the exact CloudEvent to send (sign these bytes)
 */
public record OutboxEvent(String id, String type, UUID reportId, String json) {}
