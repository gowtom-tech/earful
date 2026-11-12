package dev.earful.servlet;

import dev.earful.EarfulTelemetry;
import dev.earful.FeedbackStatus;
import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * {@code earful.decisions} (docs/telemetry.md): one per decision recorded through the triage API,
 * by the status it set and the kind of actor. Both dimensions come from fixed sets, so a caller
 * cannot mint series.
 */
final class DecisionTelemetry {
    private static final AttributeKey<String> STATUS =
            AttributeKey.stringKey("earful.report.status");
    private static final AttributeKey<String> ACTOR_KIND =
            AttributeKey.stringKey("earful.actor.kind");

    /** The kind of actor, from names like agent:devbox or person:alex: a short lowercase word. */
    private static final Pattern KIND = Pattern.compile("([a-z]{1,20}):");

    private DecisionTelemetry() {}

    /** Counts a recorded decision on {@code given}, or the global OpenTelemetry without one. */
    static void count(@Nullable OpenTelemetry given, String status, @Nullable String actor) {
        OpenTelemetry otel = given != null ? given : GlobalOpenTelemetry.getOrNoop();
        otel.getMeter(EarfulTelemetry.NAME)
                .counterBuilder("earful.decisions")
                .setUnit("{decision}")
                .setDescription(
                        "Decisions recorded through the triage API, by the status they set and the kind of actor.")
                .build()
                .add(
                        1,
                        Attributes.of(
                                STATUS,
                                FeedbackStatus.isValid(status) ? status : "other",
                                ACTOR_KIND,
                                actorKind(actor)));
    }

    /** {@code agent} for agent:devbox; other for a name without a kind, unknown for no actor. */
    static String actorKind(@Nullable String actor) {
        if (actor == null) {
            return "unknown";
        }
        Matcher m = KIND.matcher(actor);
        return m.lookingAt() ? m.group(1) : "other";
    }
}
