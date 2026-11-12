package dev.earful;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.Meter;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Context;
import java.util.Set;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * Where a service or relay sends its signals: the OpenTelemetry it was given, or the global one as
 * it is at each use, so an app that registers its SDK after building Earful still gets them. The
 * global one is read with {@code getOrNoop}, which never locks it to the no-op.
 */
final class Telemetry {
    static final AttributeKey<String> CATEGORY = AttributeKey.stringKey("earful.report.category");
    static final AttributeKey<String> OUTCOME = AttributeKey.stringKey("earful.report.outcome");
    static final AttributeKey<String> NOTIFIER = AttributeKey.stringKey("earful.notifier");

    /** The categories a refused report may name as a metric dimension; anything else is unknown. */
    private static final Set<String> KNOWN_CATEGORIES = Set.of("bug", "idea", "other");

    private final @Nullable OpenTelemetry given;

    Telemetry(@Nullable OpenTelemetry given) {
        this.given = given;
    }

    OpenTelemetry openTelemetry() {
        OpenTelemetry fixed = given;
        return fixed != null ? fixed : GlobalOpenTelemetry.getOrNoop();
    }

    Meter meter() {
        return openTelemetry().getMeter(EarfulTelemetry.NAME);
    }

    /** A span of {@code kind} under {@code parent}; the caller ends it. */
    Span start(String name, SpanKind kind, Context parent) {
        return openTelemetry()
                .getTracer(EarfulTelemetry.NAME)
                .spanBuilder(name)
                .setSpanKind(kind)
                .setParent(parent)
                .startSpan();
    }

    /** An internal span under the current one; the caller ends it. */
    Span start(String name) {
        return start(name, SpanKind.INTERNAL, Context.current());
    }

    /** Marks a span failed, with the error's text only: never anything a visitor typed. */
    static void fail(Span span, String message) {
        span.setStatus(StatusCode.ERROR, message);
    }

    /** Marks a span failed with an exception's message, or its class when it has none. */
    static void fail(Span span, Throwable error) {
        fail(span, describe(error));
    }

    /** An exception's message, or its class name when it has none. */
    static String describe(Throwable error) {
        String message = error.getMessage();
        return message != null ? message : error.getClass().getName();
    }

    /**
     * Runs {@code work} in an internal span under the current one, current while it runs, and ends
     * it however {@code work} finishes; a runtime exception marks it failed and is rethrown.
     */
    <T> T inSpan(String name, Function<Span, T> work) {
        Span span = start(name);
        try {
            return Context.current().with(span).wrapFunction(work).apply(span);
        } catch (RuntimeException e) {
            fail(span, e);
            throw e;
        } finally {
            span.end();
        }
    }

    /** A refused or spam report's category as a metric dimension: a known one, else unknown. */
    static String categoryDimension(@Nullable String category) {
        return category != null && KNOWN_CATEGORIES.contains(category) ? category : "unknown";
    }

    void countReport(String category, String outcome) {
        meter().counterBuilder("earful.reports")
                .setUnit("{report}")
                .setDescription("Reports submitted, by category and outcome (accepted, refused).")
                .build()
                .add(1, Attributes.of(CATEGORY, category, OUTCOME, outcome));
    }

    void countNotification(String notifier, String outcome) {
        meter().counterBuilder("earful.notifications")
                .setUnit("{notification}")
                .setDescription("Notifier deliveries, by notifier and outcome (sent, failed).")
                .build()
                .add(
                        1,
                        Attributes.of(
                                NOTIFIER,
                                notifier,
                                AttributeKey.stringKey("earful.notification.outcome"),
                                outcome));
    }
}
