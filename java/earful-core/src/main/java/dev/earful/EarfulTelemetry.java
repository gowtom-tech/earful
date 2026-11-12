package dev.earful;

import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator;
import io.opentelemetry.context.Context;
import java.util.HashMap;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Earful's own OpenTelemetry signals (docs/telemetry.md), through the OpenTelemetry API only: a
 * no-op until the application registers an SDK or runs the Java agent. Spans come from the tracer
 * {@value #NAME}, metrics from the meter of the same name. Spans: {@code earful.report.submit} (one
 * per report) with children {@code earful.attachments.process}, {@code earful.files.save}, {@code
 * earful.store.save} and {@code earful.notify} (one per notifier), and the relay's {@code
 * earful.event.deliver}. Metrics: {@code earful.reports}, {@code earful.notifications}, {@code
 * earful.decisions} and the relay's {@code earful.events.*}. None of them ever carries the reply
 * email or the visitor's words.
 *
 * <p>Each builder ({@link FeedbackService.Builder}, {@link EventRelay.Builder}, the triage
 * servlet's) takes an {@code OpenTelemetry}; without one, Earful uses {@code GlobalOpenTelemetry}
 * as it is when a signal is emitted.
 */
public final class EarfulTelemetry {
    /** The tracer and meter name: {@code "Earful"}. */
    public static final String NAME = "Earful";

    private EarfulTelemetry() {}

    /**
     * The W3C trace context of the current span, for an event's CloudEvents tracing attributes;
     * null outside a valid span. Pass it to {@link EventingStore#wrap(FeedbackStore,
     * java.util.List, EventOptions, java.time.Clock, java.util.function.Supplier)} as {@code
     * EarfulTelemetry::currentTraceContext} (the short {@code wrap} uses it already).
     */
    public static @Nullable EventTraceContext currentTraceContext() {
        Map<String, String> headers = new HashMap<>();
        W3CTraceContextPropagator.getInstance()
                .inject(
                        Context.current(),
                        headers,
                        (carrier, key, value) -> headers.put(key, value));
        String traceParent = headers.get("traceparent");
        return traceParent == null
                ? null
                : new EventTraceContext(traceParent, headers.get("tracestate"));
    }
}
