package dev.earful.testing;

import static org.assertj.core.api.Assertions.assertThat;

import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.metrics.SdkMeterProvider;
import io.opentelemetry.sdk.metrics.data.DoublePointData;
import io.opentelemetry.sdk.metrics.data.LongPointData;
import io.opentelemetry.sdk.metrics.data.MetricData;
import io.opentelemetry.sdk.metrics.data.PointData;
import io.opentelemetry.sdk.testing.exporter.InMemoryMetricReader;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.data.SpanData;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * An OpenTelemetry SDK of its own, with in-memory span and metric exporters: pass {@link #sdk} to a
 * builder's {@code openTelemetry(...)} and read back what Earful emitted. Never the global one, so
 * tests running in parallel do not see each other's signals.
 */
public final class TelemetryCapture implements AutoCloseable {
    private final InMemorySpanExporter spanExporter = InMemorySpanExporter.create();
    private final InMemoryMetricReader metricReader = InMemoryMetricReader.create();

    /** The SDK to hand to Earful. */
    public final OpenTelemetrySdk sdk =
            OpenTelemetrySdk.builder()
                    .setTracerProvider(
                            SdkTracerProvider.builder()
                                    .addSpanProcessor(SimpleSpanProcessor.create(spanExporter))
                                    .build())
                    .setMeterProvider(
                            SdkMeterProvider.builder().registerMetricReader(metricReader).build())
                    .build();

    /** Every ended span, in the order they ended. */
    public List<SpanData> spans() {
        return spanExporter.getFinishedSpanItems();
    }

    /** The ended spans named {@code name}. */
    public List<SpanData> spans(String name) {
        return spans().stream().filter(s -> s.getName().equals(name)).toList();
    }

    /** The one ended span named {@code name}; fails when there is not exactly one. */
    public SpanData span(String name) {
        List<SpanData> found = spans(name);
        assertThat(found).as("spans named " + name).hasSize(1);
        return found.get(0);
    }

    /** A string attribute of a span, or null. */
    public static @Nullable String attribute(SpanData span, String key) {
        return span.getAttributes().get(AttributeKey.stringKey(key));
    }

    /**
     * The attribute sets of every point of instrument {@code name}, as strings, e.g. to check that
     * no dimension ever holds a value outside a fixed set.
     */
    public List<Map<String, String>> points(String name) {
        List<Map<String, String>> found = new ArrayList<>();
        for (PointData point : pointData(name)) {
            found.add(strings(point.getAttributes()));
        }
        return found;
    }

    /**
     * The value of instrument {@code name} at the point whose attributes are exactly {@code
     * attributes}: a counter's total or a gauge's last value; null when there is no such point.
     */
    public @Nullable Double value(String name, Map<String, String> attributes) {
        for (PointData point : pointData(name)) {
            if (strings(point.getAttributes()).equals(attributes)) {
                return numeric(point);
            }
        }
        return null;
    }

    /** A counter's total at exactly {@code attributes}; 0 when it never counted there. */
    public long count(String name, Map<String, String> attributes) {
        Double found = value(name, attributes);
        return found == null ? 0 : found.longValue();
    }

    private List<PointData> pointData(String name) {
        List<PointData> found = new ArrayList<>();
        for (MetricData metric : metricReader.collectAllMetrics()) {
            if (metric.getName().equals(name)) {
                found.addAll(metric.getData().getPoints());
            }
        }
        return found;
    }

    private static Map<String, String> strings(Attributes attributes) {
        Map<String, String> map = new java.util.TreeMap<>();
        attributes.forEach((k, v) -> map.put(k.getKey(), String.valueOf(v)));
        return map;
    }

    private static double numeric(PointData point) {
        if (point instanceof LongPointData l) {
            return l.getValue();
        }
        if (point instanceof DoublePointData d) {
            return d.getValue();
        }
        throw new AssertionError("not a counter or gauge point: " + point);
    }

    @Override
    public void close() {
        sdk.close();
    }
}
