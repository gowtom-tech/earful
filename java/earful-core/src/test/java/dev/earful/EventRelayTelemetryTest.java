package dev.earful;

import static dev.earful.testing.TelemetryCapture.attribute;
import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MutableClock;
import dev.earful.testing.RecordingPublisher;
import dev.earful.testing.TelemetryCapture;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * The relay's signals (docs/telemetry.md): one producer span per delivery in the trace the event
 * carries, and the {@code earful.events.*} counters and gauges by publisher.
 */
class EventRelayTelemetryTest {
    private static final String TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
    private static final String PARENT_SPAN_ID = "00f067aa0ba902b7";
    private static final EventTraceContext VISITOR_TRACE =
            new EventTraceContext("00-" + TRACE_ID + "-" + PARENT_SPAN_ID + "-01", "congo=t61");
    private static final Map<String, String> TASKS = Map.of("publisher", "tasks");

    private final TelemetryCapture telemetry = new TelemetryCapture();
    private final MutableClock clock = new MutableClock(Instant.parse("2026-11-08T10:00:00Z"));
    private final MemoryFeedbackStore raw = new MemoryFeedbackStore();
    private final RecordingPublisher tasks = new RecordingPublisher("tasks");

    @AfterEach
    void close() {
        telemetry.close();
    }

    private EventOptions options(int maxAttempts) {
        return EventOptions.builder("https://shop.example")
                .maxAttempts(maxAttempts)
                .backoffBase(Duration.ofSeconds(1))
                .backoffMax(Duration.ofSeconds(1))
                .build();
    }

    /** Saves one report through an eventing store whose events carry {@code trace}. */
    private FeedbackReport saveOne(@Nullable EventTraceContext trace, EventOptions options) {
        FeedbackStore store = EventingStore.wrap(raw, List.of(tasks), options, clock, () -> trace);
        FeedbackReport report = EventingStoreTest.newReport();
        store.save(report);
        return report;
    }

    private EventRelay relay(EventOptions options) {
        return EventRelay.builder(raw, List.of(tasks), options)
                .clock(clock)
                .random(() -> 0.999999)
                .openTelemetry(telemetry.sdk)
                .build();
    }

    @Test
    void each_delivery_is_a_producer_span_in_the_trace_the_event_carries() throws Exception {
        EventOptions options = options(5);
        FeedbackReport report = saveOne(VISITOR_TRACE, options);

        relay(options).relayOnce();

        SpanData span = telemetry.span("earful.event.deliver");
        assertThat(span.getKind()).isEqualTo(SpanKind.PRODUCER);
        assertThat(span.getTraceId()).isEqualTo(TRACE_ID);
        assertThat(span.getParentSpanId()).isEqualTo(PARENT_SPAN_ID);
        assertThat(span.getStatus().getStatusCode()).isEqualTo(StatusCode.UNSET);
        String eventId = tasks.events.element().id();
        assertThat(attribute(span, "messaging.system")).isEqualTo("earful");
        assertThat(attribute(span, "messaging.operation.type")).isEqualTo("send");
        assertThat(attribute(span, "messaging.destination.name")).isEqualTo("tasks");
        assertThat(attribute(span, "messaging.message.id")).isEqualTo(eventId);
        assertThat(attribute(span, "earful.event.type")).isEqualTo(ReportEventTypes.CREATED);
        assertThat(attribute(span, "earful.report.id")).isEqualTo(report.id().toString());
        assertThat(telemetry.count("earful.events.delivered", TASKS)).isEqualTo(1);
    }

    @Test
    void an_event_without_a_trace_is_delivered_in_a_trace_of_its_own() throws Exception {
        EventOptions options = options(5);
        saveOne(null, options);

        relay(options).relayOnce();

        SpanData span = telemetry.span("earful.event.deliver");
        assertThat(span.getParentSpanContext().isValid()).isFalse();
        assertThat(span.getTraceId()).isNotEqualTo(TRACE_ID);
    }

    @Test
    void retries_stay_in_the_visitors_trace_and_failures_are_counted_then_dead_lettered()
            throws Exception {
        EventOptions options = options(2);
        saveOne(VISITOR_TRACE, options);
        tasks.down.set(true);
        EventRelay relay = relay(options);

        relay.relayOnce();
        assertThat(telemetry.count("earful.events.failed", TASKS)).isEqualTo(1);
        assertThat(telemetry.count("earful.events.dead_lettered", TASKS)).isZero();
        clock.advance(Duration.ofSeconds(5));
        relay.relayOnce();

        List<SpanData> attempts = telemetry.spans("earful.event.deliver");
        assertThat(attempts).hasSize(2);
        for (SpanData attempt : attempts) {
            assertThat(attempt.getTraceId()).isEqualTo(TRACE_ID);
            assertThat(attempt.getParentSpanId()).isEqualTo(PARENT_SPAN_ID);
            assertThat(attempt.getStatus().getStatusCode()).isEqualTo(StatusCode.ERROR);
            assertThat(attempt.getStatus().getDescription()).isEqualTo("tasks is down");
        }
        assertThat(telemetry.count("earful.events.failed", TASKS)).isEqualTo(1);
        assertThat(telemetry.count("earful.events.dead_lettered", TASKS)).isEqualTo(1);
        assertThat(telemetry.count("earful.events.delivered", TASKS)).isZero();
    }

    @Test
    void gauges_show_what_is_waiting_per_publisher_as_of_the_last_stats() {
        EventOptions options = options(5);
        saveOne(null, options);
        EventRelay relay = relay(options);
        clock.advance(Duration.ofSeconds(30));

        relay.stats();

        assertThat(telemetry.value("earful.events.pending", TASKS)).isEqualTo(1.0);
        assertThat(telemetry.value("earful.events.dead", TASKS)).isEqualTo(0.0);
        assertThat(telemetry.value("earful.events.oldest_pending_age", TASKS)).isEqualTo(30.0);
    }

    @Test
    void gauges_stop_reporting_once_the_relay_is_closed() {
        EventOptions options = options(5);
        saveOne(null, options);
        EventRelay relay = relay(options);
        relay.stats();
        assertThat(telemetry.points("earful.events.pending")).containsExactly(TASKS);

        relay.close();

        assertThat(telemetry.points("earful.events.pending")).isEmpty();
    }
}
