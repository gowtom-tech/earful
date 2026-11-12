package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.api.trace.TraceFlags;
import io.opentelemetry.api.trace.TraceState;
import io.opentelemetry.context.Context;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

/** The trace context an event takes from the current span. */
class EarfulTelemetryTest {
    @Test
    void names_apps_listen_to() {
        assertThat(EarfulTelemetry.NAME).isEqualTo("Earful");
    }

    @Test
    void there_is_no_trace_context_outside_a_span() {
        assertThat(EarfulTelemetry.currentTraceContext()).isNull();
    }

    @Test
    void the_current_span_gives_its_traceparent_and_tracestate() {
        SpanContext remote =
                SpanContext.createFromRemoteParent(
                        "4bf92f3577b34da6a3ce929d0e0e4736",
                        "00f067aa0ba902b7",
                        TraceFlags.getSampled(),
                        TraceState.builder().put("congo", "t61").put("rojo", "00f").build());
        AtomicReference<EventTraceContext> seen = new AtomicReference<>();

        Context.root()
                .with(Span.wrap(remote))
                .wrap(() -> seen.set(EarfulTelemetry.currentTraceContext()))
                .run();

        assertThat(seen.get())
                .isEqualTo(
                        new EventTraceContext(
                                "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                                "rojo=00f,congo=t61"));
        assertThat(seen.get().isValidTraceParent()).isTrue();
    }
}
