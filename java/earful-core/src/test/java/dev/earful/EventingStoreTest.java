package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.testing.MemoryDelivery;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.RecordingPublisher;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/**
 * Saves and status changes write their events through the outbox; ported from the store cases of
 * .NET's EventRelayTests.
 */
class EventingStoreTest {
    private static final String SOURCE = "https://shop.example";
    private static final EventOptions OPTIONS = EventOptions.builder(SOURCE).build();

    static FeedbackReport newReport() {
        return new FeedbackReport(
                UUID.randomUUID(),
                "bug",
                "It broke",
                "me@example.com",
                null,
                null,
                null,
                List.of(),
                FeedbackStatus.NEW,
                Instant.now(),
                null,
                null);
    }

    private static String created(UUID id) {
        return ReportEvents.eventId(id, ReportEventTypes.CREATED, 1);
    }

    private static String changed(UUID id, int sequence) {
        return ReportEvents.eventId(id, ReportEventTypes.STATUS_CHANGED, sequence);
    }

    @Test
    void fails_loudly_when_publishers_are_configured_and_the_store_has_no_outbox() {
        FeedbackStore plain = report -> {};
        assertThatThrownBy(
                        () ->
                                EventingStore.wrap(
                                        plain, List.of(new RecordingPublisher("tasks")), OPTIONS))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("no outbox")
                .hasMessageContaining("tasks");
        assertThat(EventingStore.wrap(plain, List.of(), OPTIONS)).isSameAs(plain);
    }

    @Test
    void refuses_duplicate_or_empty_names_a_missing_source_and_a_lease_shorter_than_the_timeout() {
        MemoryFeedbackStore store = new MemoryFeedbackStore();
        assertThatThrownBy(
                        () ->
                                EventingStore.wrap(
                                        store,
                                        List.of(
                                                new RecordingPublisher("x"),
                                                new RecordingPublisher("x")),
                                        OPTIONS))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(
                        () ->
                                EventingStore.wrap(
                                        store, List.of(new RecordingPublisher("")), OPTIONS))
                .isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> EventOptions.builder("").build())
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> EventOptions.builder("s").lease(Duration.ofSeconds(30)).build())
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> EventOptions.builder("s").maxAttempts(0).build())
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void writes_one_created_event_per_publisher_with_the_email_only_on_opt_in() {
        MemoryFeedbackStore raw = new MemoryFeedbackStore();
        Instant written = Instant.parse("2026-11-08T10:00:00Z");
        FeedbackStore store =
                EventingStore.wrap(
                        raw,
                        List.of(
                                new RecordingPublisher("hook"),
                                new RecordingPublisher("desk", true)),
                        OPTIONS,
                        Clock.fixed(written, ZoneOffset.UTC),
                        () -> null);
        FeedbackReport r = newReport();
        store.save(r);
        assertThat(raw.reports).containsKey(r.id());
        MemoryDelivery hook = raw.delivery(created(r.id()), "hook");
        MemoryDelivery desk = raw.delivery(created(r.id()), "desk");
        assertThat(hook.payload()).isEqualTo(ReportEvents.created(r, SOURCE, false, null));
        assertThat(hook.payload()).doesNotContain("me@example.com");
        assertThat(desk.payload()).contains("\"contactEmail\":\"me@example.com\"");
        assertThat(hook.entry().createdAt()).isEqualTo(written);
        assertThat(hook.entry().type()).isEqualTo(ReportEventTypes.CREATED);
        assertThat(hook.entry().reportId()).isEqualTo(r.id());
        assertThat(raw.deliveries()).hasSize(2);
    }

    @Test
    void writes_a_status_changed_event_when_the_status_changes_and_none_when_it_does_not() {
        MemoryFeedbackStore raw = new MemoryFeedbackStore();
        TriageStore store =
                (TriageStore)
                        EventingStore.wrap(raw, List.of(new RecordingPublisher("hook")), OPTIONS);
        FeedbackReport r = newReport();
        store.save(r);
        assertThat(store.setStatus(r.id(), FeedbackStatus.ADDRESSED, "fixed", null)).isTrue();
        assertThat(store.setStatus(r.id(), FeedbackStatus.ADDRESSED, "fixed again", null)).isTrue();
        assertThat(store.setStatus(r.id(), FeedbackStatus.NEW, null, null)).isTrue();
        assertThat(raw.deliveries())
                .filteredOn(d -> d.entry().type().equals(ReportEventTypes.STATUS_CHANGED))
                .extracting(d -> d.entry().eventId())
                .containsExactly(changed(r.id(), 1), changed(r.id(), 2));
        assertThat(raw.find(r.id().toString()).orElseThrow().resolution()).isNull();
        assertThat(store.setStatus(UUID.randomUUID(), FeedbackStatus.ADDRESSED, null, null))
                .isFalse();
    }

    @Test
    void puts_who_changed_the_status_and_why_on_the_event_only_when_given() {
        MemoryFeedbackStore raw = new MemoryFeedbackStore();
        TriageStore store =
                (TriageStore)
                        EventingStore.wrap(raw, List.of(new RecordingPublisher("hook")), OPTIONS);
        FeedbackReport r = newReport();
        store.save(r);
        StatusChangeDetails details =
                new StatusChangeDetails(
                        "agent:triage-bot",
                        "Looks automated",
                        List.of(new StatusChangeDetails.Link("pull-request", "https://x/pull/1")));
        assertThat(store.setStatus(r.id(), FeedbackStatus.DISMISSED, "spam", details)).isTrue();
        assertThat(store.setStatus(r.id(), FeedbackStatus.NEW, null, null)).isTrue();
        String first = raw.delivery(changed(r.id(), 1), "hook").payload();
        String second = raw.delivery(changed(r.id(), 2), "hook").payload();
        assertThat(first)
                .contains(
                        "\"actor\":\"agent:triage-bot\",\"reason\":\"Looks automated\","
                                + "\"links\":[{\"rel\":\"pull-request\",\"href\":\"https://x/pull/1\"}]}");
        assertThat(second).doesNotContain("actor");

        // A store without events just sets the status.
        MemoryFeedbackStore plain = new MemoryFeedbackStore();
        plain.save(r);
        assertThat(
                        plain.setStatus(
                                r.id(),
                                FeedbackStatus.ADDRESSED,
                                null,
                                new StatusChangeDetails("x", null, List.of())))
                .isTrue();
        assertThat(plain.deliveries()).isEmpty();
    }

    @Test
    void carries_the_trace_of_the_work_that_wrote_the_event() {
        MemoryFeedbackStore raw = new MemoryFeedbackStore();
        EventTraceContext trace =
                new EventTraceContext(
                        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", "congo=t61");
        TriageStore store =
                (TriageStore)
                        EventingStore.wrap(
                                raw,
                                List.of(new RecordingPublisher("hook")),
                                OPTIONS,
                                Clock.systemUTC(),
                                () -> trace);
        FeedbackReport r = newReport();
        store.save(r);
        store.setStatus(r.id(), FeedbackStatus.ADDRESSED, null, null);
        assertThat(raw.deliveries())
                .hasSize(2)
                .allSatisfy(
                        d ->
                                assertThat(d.payload())
                                        .contains(
                                                "\"traceparent\":\"" + trace.traceParent() + "\"",
                                                "\"tracestate\":\"congo=t61\""));
    }

    @Test
    void the_feedback_service_writes_the_created_event_of_the_report_it_stores() {
        MemoryFeedbackStore raw = new MemoryFeedbackStore();
        FeedbackStore store =
                EventingStore.wrap(raw, List.of(new RecordingPublisher("hook")), OPTIONS);
        SubmitResult result =
                FeedbackService.builder(store)
                        .dispatcher(NotificationDispatcher.INLINE)
                        .build()
                        .submit(
                                new RawSubmission(
                                        "bug",
                                        "The Pay button does nothing.",
                                        "me@example.com",
                                        "/checkout",
                                        List.of(),
                                        null,
                                        null),
                                SubmissionContext.ANONYMOUS);
        UUID id = ((SubmitResult.Accepted) result).id();
        FeedbackReport stored = raw.reports.get(id);
        assertThat(raw.delivery(created(id), "hook").payload())
                .isEqualTo(ReportEvents.created(stored, SOURCE, false, null));
    }

    @Test
    void passes_the_outbox_through_to_the_store_it_wraps() {
        MemoryFeedbackStore raw = new MemoryFeedbackStore();
        OutboxStore store =
                (OutboxStore)
                        EventingStore.wrap(raw, List.of(new RecordingPublisher("hook")), OPTIONS);
        FeedbackReport r = newReport();
        store.save(r);
        Instant now = Instant.now().plusSeconds(1);
        List<ClaimedDelivery> claimed = store.claimPending("hook", 10, now, Duration.ofMinutes(1));
        assertThat(claimed).hasSize(1);
        String lease = claimed.get(0).lease();
        assertThat(store.markFailed(created(r.id()), "hook", lease, "boom", now)).isTrue();
        assertThat(raw.delivery(created(r.id()), "hook").lastError()).isEqualTo("boom");
        assertThat(store.outboxStats("hook")).isEqualTo(raw.outboxStats("hook"));
        assertThat(store.list(null, 10)).containsExactly(r);
        assertThat(store.find(r.shortRef())).contains(r);
        assertThat(store.anonymizeReporter("nobody").reports()).isZero();
        assertThat(store.redrive(RedriveFilter.publisher("hook"), now)).isZero();
        assertThat(store.purgeDelivered(now)).isZero();
    }
}
