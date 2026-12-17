package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.testing.MemoryDelivery;
import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.MutableClock;
import dev.earful.testing.RecordingPublisher;
import dev.earful.testing.Waiting;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;

/** Ported from .NET's EventRelayTests: leases, backoff, dead letters, stats, the loops. */
class EventRelayTest {
    private static final String SOURCE = "https://shop.example";
    private static final Duration WAIT = Duration.ofSeconds(10);

    private final MutableClock clock = new MutableClock(Instant.parse("2026-11-08T10:00:00Z"));
    private final MemoryFeedbackStore raw = new MemoryFeedbackStore();

    private static EventOptions.Builder options() {
        return EventOptions.builder(SOURCE).backoffBase(Duration.ofSeconds(10));
    }

    /** The store to write through, with {@code reports} reports saved. */
    private OutboxStore setup(List<? extends EventPublisher> publishers, int reports) {
        OutboxStore store =
                (OutboxStore)
                        EventingStore.wrap(raw, publishers, options().build(), clock, () -> null);
        for (int i = 0; i < reports; i++) {
            store.save(EventingStoreTest.newReport());
        }
        return store;
    }

    private EventRelay.Builder relay(
            FeedbackStore store, List<? extends EventPublisher> publishers, EventOptions options) {
        return EventRelay.builder(store, publishers, options).clock(clock).random(() -> 0.999999);
    }

    private static PublisherPass pass(int claimed, int delivered, int failed, int dead) {
        return new PublisherPass(claimed, delivered, failed, dead, 0);
    }

    @Test
    void backoff_doubles_caps_and_jitters_between_half_and_all() {
        Duration b = Duration.ofSeconds(1);
        Duration max = Duration.ofMinutes(1);
        assertThat(EventRelay.backoffDelay(1, b, max, 0.999999)).isEqualTo(Duration.ofSeconds(1));
        assertThat(EventRelay.backoffDelay(1, b, max, 0)).isEqualTo(Duration.ofMillis(500));
        assertThat(EventRelay.backoffDelay(4, b, max, 0.999999)).isEqualTo(Duration.ofSeconds(8));
        assertThat(EventRelay.backoffDelay(30, b, max, 0.999999)).isEqualTo(max);
        EventOptions defaults = EventOptions.builder(SOURCE).build();
        double hours = 0;
        for (int attempt = 1; attempt <= 9; attempt++) {
            hours +=
                    EventRelay.backoffDelay(
                                            attempt,
                                            defaults.backoffBase(),
                                            defaults.backoffMax(),
                                            0.999999)
                                    .toMillis()
                            / 3_600_000.0;
        }
        assertThat(hours).isBetween(20.0, 30.0);
    }

    @Test
    void fails_loudly_when_the_store_has_no_outbox() {
        FeedbackStore plain = report -> {};
        assertThatThrownBy(
                        () ->
                                EventRelay.builder(
                                                plain,
                                                List.of(new RecordingPublisher("hook")),
                                                options().build())
                                        .build())
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("no outbox");
    }

    @Test
    void publishes_the_stored_bytes_once_and_records_the_delivery() throws Exception {
        RecordingPublisher hook = new RecordingPublisher("hook");
        OutboxStore store = setup(List.of(hook), 1);
        try (EventRelay relay = relay(store, List.of(hook), options().build()).build()) {
            assertThat(relay.relayOnce()).containsEntry("hook", pass(1, 1, 0, 0));
            assertThat(hook.events).hasSize(1);
            OutboxEvent sent = hook.events.peek();
            MemoryDelivery delivery = raw.deliveries().get(0);
            assertThat(sent.id()).isEqualTo(delivery.entry().eventId());
            assertThat(sent.json()).isEqualTo(delivery.payload());
            assertThat(delivery.state()).isEqualTo("delivered");
            assertThat(delivery.deliveredAt()).isEqualTo(clock.instant());
            relay.relayOnce();
            assertThat(hook.events).hasSize(1);
        }
    }

    /**
     * A store blip after a good send must not spend an attempt: the event was delivered, so it is
     * neither failed nor dead, and it is sent again (consumers deduplicate by id).
     */
    @Test
    void counts_an_event_it_sent_but_could_not_record_as_neither_failed_nor_dead()
            throws Exception {
        RecordingPublisher hook = new RecordingPublisher("hook");
        OutboxStore store = setup(List.of(hook), 1);
        OutboxStore recordFails =
                (OutboxStore)
                        Proxy.newProxyInstance(
                                OutboxStore.class.getClassLoader(),
                                new Class<?>[] {OutboxStore.class},
                                (proxy, method, args) -> {
                                    if (method.getName().equals("markDelivered")) {
                                        throw new IllegalStateException("db down");
                                    }
                                    try {
                                        return method.invoke(store, args);
                                    } catch (InvocationTargetException e) {
                                        throw e.getCause();
                                    }
                                });
        try (EventRelay relay = relay(recordFails, List.of(hook), options().build()).build()) {
            assertThat(relay.relayOnce()).containsEntry("hook", pass(1, 0, 0, 0));
        }
        assertThat(hook.events).hasSize(1);
        assertThat(raw.deliveries().get(0).attempts()).isEqualTo(1);
    }

    @Test
    void retries_after_the_backoff_not_before() throws Exception {
        RecordingPublisher hook = new RecordingPublisher("hook");
        hook.down.set(true);
        OutboxStore store = setup(List.of(hook), 1);
        try (EventRelay relay = relay(store, List.of(hook), options().build()).build()) {
            assertThat(relay.relayOnce().get("hook").failed()).isEqualTo(1);
            assertThat(raw.deliveries().get(0).lastError()).isEqualTo("hook is down");
            hook.down.set(false);
            clock.advance(Duration.ofSeconds(9));
            assertThat(relay.relayOnce().get("hook").claimed()).isZero();
            clock.advance(Duration.ofSeconds(1));
            assertThat(relay.relayOnce().get("hook").delivered()).isEqualTo(1);
        }
    }

    @Test
    void dead_letters_after_max_attempts_and_delivers_after_a_redrive() throws Exception {
        RecordingPublisher hook = new RecordingPublisher("hook");
        hook.down.set(true);
        OutboxStore store = setup(List.of(hook), 1);
        EventOptions options = options().maxAttempts(3).backoffBase(Duration.ofSeconds(1)).build();
        try (EventRelay relay = relay(store, List.of(hook), options).build()) {
            for (int i = 0; i < 5; i++) {
                relay.relayOnce();
                clock.advance(Duration.ofSeconds(10));
            }
            MemoryDelivery delivery = raw.deliveries().get(0);
            assertThat(delivery.state()).isEqualTo("dead");
            assertThat(delivery.attempts()).isEqualTo(3);
            assertThat(delivery.lastError()).isEqualTo("hook is down");
            assertThat(relay.stats()).containsEntry("hook", new OutboxStats(0, 1, null));
            hook.down.set(false);
            assertThat(store.redrive(RedriveFilter.publisher("hook"), clock.instant()))
                    .isEqualTo(1);
            assertThat(relay.relayOnce().get("hook").delivered()).isEqualTo(1);
        }
    }

    @Test
    void keeps_publishers_apart() throws Exception {
        RecordingPublisher good = new RecordingPublisher("good");
        RecordingPublisher bad = new RecordingPublisher("bad");
        bad.down.set(true);
        OutboxStore store = setup(List.of(good, bad), 3);
        try (EventRelay relay = relay(store, List.of(good, bad), options().build()).build()) {
            Map<String, PublisherPass> passes = relay.relayOnce();
            assertThat(passes).containsEntry("good", pass(3, 3, 0, 0));
            assertThat(passes).containsEntry("bad", pass(3, 0, 3, 0));
            assertThat(passes.keySet()).containsExactly("good", "bad");
            bad.down.set(false);
            clock.advance(Duration.ofDays(1));
            relay.relayOnce();
        }
        assertThat(good.events).hasSize(3);
        assertThat(bad.events).hasSize(3);
    }

    @Test
    void relays_an_event_type_it_has_never_heard_of_untouched() throws Exception {
        RecordingPublisher hook = new RecordingPublisher("hook");
        FeedbackReport r = EventingStoreTest.newReport();
        String type = "dev.earful.report.decision_recorded.v1";
        String json = "{\"type\":\"" + type + "\",\"data\":{\"decision\":\"pursue\"}}";
        String id = r.id() + ":" + type + ":1";
        raw.saveWithEvents(
                r, List.of(new OutboxEntry(id, "hook", type, r.id(), json, clock.instant())));
        try (EventRelay relay = relay(raw, List.of(hook), options().build()).build()) {
            assertThat(relay.relayOnce().get("hook").delivered()).isEqualTo(1);
        }
        assertThat(hook.events).containsExactly(new OutboxEvent(id, type, r.id(), json));
    }

    /** A publisher that takes {@code each} of the test clock's time per event. */
    private record ClockPublisher(MutableClock clock, Duration each, List<String> sent)
            implements EventPublisher {
        @Override
        public String name() {
            return "slow";
        }

        @Override
        public void publish(OutboxEvent event) {
            clock.advance(each);
            sent.add(event.id());
        }
    }

    @Test
    void hands_back_what_it_cannot_send_within_its_lease_without_spending_an_attempt()
            throws Exception {
        // Each publish takes 40 ms of a 100 ms lease with a 60 ms timeout, so only two fit: a
        // third could still be running when the lease runs out and another relay claims it.
        ClockPublisher slow = new ClockPublisher(clock, Duration.ofMillis(40), new ArrayList<>());
        OutboxStore store = setup(List.of(slow), 6);
        EventOptions options =
                EventOptions.builder("s")
                        .lease(Duration.ofMillis(100))
                        .publishTimeout(Duration.ofMillis(60))
                        .build();
        try (EventRelay relay = relay(store, List.of(slow), options).build()) {
            assertThat(relay.relayOnce()).containsEntry("slow", new PublisherPass(6, 2, 0, 0, 4));
            List<MemoryDelivery> waiting =
                    raw.deliveries().stream().filter(d -> d.state().equals("pending")).toList();
            assertThat(waiting)
                    .hasSize(4)
                    .allSatisfy(
                            d -> {
                                assertThat(d.attempts()).isZero();
                                assertThat(d.lockedUntil()).isEqualTo(Instant.EPOCH);
                            });
            relay.relayOnce();
            relay.relayOnce();
        }
        assertThat(slow.sent()).hasSize(6).doesNotHaveDuplicates();
    }

    /** A publisher that waits, on its first event, until the test lets it go on. */
    private static final class GatePublisher implements EventPublisher {
        final CountDownLatch started = new CountDownLatch(1);
        final CountDownLatch finish = new CountDownLatch(1);
        final List<String> sent = new CopyOnWriteArrayList<>();
        private final String name;

        GatePublisher(String name) {
            this.name = name;
        }

        @Override
        public String name() {
            return name;
        }

        @Override
        public void publish(OutboxEvent event) throws InterruptedException {
            started.countDown();
            finish.await();
            sent.add(event.id());
        }
    }

    @Test
    void hands_back_what_it_leased_but_had_not_sent_when_stopped_keeping_the_last_error()
            throws Exception {
        RecordingPublisher down = new RecordingPublisher("hook");
        down.down.set(true);
        OutboxStore store = setup(List.of(down), 2);
        try (EventRelay first = relay(store, List.of(down), options().build()).build()) {
            first.relayOnce();
        }
        clock.advance(Duration.ofDays(1));

        GatePublisher hook = new GatePublisher("hook");
        EventRelay relay = relay(store, List.of(hook), options().build()).build();
        CompletableFuture<Map<String, PublisherPass>> pass =
                CompletableFuture.supplyAsync(
                        () -> {
                            try {
                                return relay.relayOnce();
                            } catch (InterruptedException e) {
                                throw new IllegalStateException(e);
                            }
                        });
        hook.started.await();
        relay.close();
        hook.finish.countDown();
        assertThat(pass.get()).containsEntry("hook", new PublisherPass(2, 1, 0, 0, 1));
        List<MemoryDelivery> back =
                raw.deliveries().stream().filter(d -> d.state().equals("pending")).toList();
        assertThat(back).hasSize(1);
        assertThat(back.get(0).attempts()).isEqualTo(1);
        assertThat(back.get(0).lastError()).isEqualTo("hook is down");
        assertThat(back.get(0).lease()).isNull();
        assertThat(back.get(0).nextAttemptAt()).isBeforeOrEqualTo(clock.instant());
    }

    @Test
    void runs_each_publisher_on_its_own_schedule_so_a_slow_one_does_not_hold_up_the_others()
            throws Exception {
        GatePublisher slow = new GatePublisher("slow");
        RecordingPublisher fast = new RecordingPublisher("fast");
        OutboxStore store = setup(List.of(slow, fast), 3);
        // One delivery per pass and a long interval: the fast publisher needs three passes in a
        // row, while the slow one is stuck on its first.
        EventOptions options =
                EventOptions.builder("s").batchSize(1).interval(Duration.ofMinutes(1)).build();
        try (EventRelay relay = EventRelay.builder(store, List.of(slow, fast), options).build()) {
            relay.start();
            Waiting.until(() -> fast.events.size() == 3, WAIT);
            assertThat(slow.sent).isEmpty();
            slow.finish.countDown();
        }
        assertThat(slow.sent).hasSizeBetween(1, 3);
    }

    /** A publisher that never answers until interrupted. */
    private static final class HangingPublisher implements EventPublisher {
        @Override
        public String name() {
            return "hanging";
        }

        @Override
        public void publish(OutboxEvent event) throws InterruptedException {
            new CountDownLatch(1).await();
        }
    }

    @Test
    void times_out_a_hanging_publish_and_retries_it() throws Exception {
        HangingPublisher hanging = new HangingPublisher();
        OutboxStore store = setup(List.of(hanging), 1);
        EventOptions options =
                EventOptions.builder("s").publishTimeout(Duration.ofMillis(50)).build();
        try (EventRelay relay = relay(store, List.of(hanging), options).build()) {
            assertThat(relay.relayOnce().get("hanging").failed()).isEqualTo(1);
        }
        assertThat(raw.deliveries().get(0).lastError()).isEqualTo("timed out after 0.1 s");
    }

    @Test
    void reports_what_is_waiting_per_publisher_after_each_pass() throws Exception {
        RecordingPublisher hook = new RecordingPublisher("gauged");
        hook.down.set(true);
        Instant written = clock.instant();
        OutboxStore store = setup(List.of(hook), 2);
        Map<String, OutboxStats> seen = new ConcurrentHashMap<>();
        EventOptions options = EventOptions.builder("s").interval(Duration.ofMinutes(1)).build();
        try (EventRelay relay =
                relay(store, List.of(hook), options).onStats(seen::putAll).build()) {
            relay.relayOnce();
            assertThat(relay.stats()).containsEntry("gauged", new OutboxStats(2, 0, written));
            relay.start();
            Waiting.until(() -> seen.containsKey("gauged"), WAIT);
        }
        assertThat(seen).containsEntry("gauged", new OutboxStats(2, 0, written));
    }

    @Test
    void
            delivers_every_event_exactly_once_per_publisher_across_a_restart_while_the_target_was_down()
                    throws Exception {
        RecordingPublisher hook = new RecordingPublisher("hook");
        RecordingPublisher desk = new RecordingPublisher("desk", true);
        hook.down.set(true);
        desk.down.set(true);
        List<RecordingPublisher> publishers = List.of(hook, desk);
        EventOptions options =
                EventOptions.builder(SOURCE)
                        .interval(Duration.ofMillis(5))
                        .backoffBase(Duration.ofMillis(5))
                        .backoffMax(Duration.ofMillis(20))
                        // Out of reach: how many attempts fit in the outage depends on the machine.
                        .maxAttempts(1_000)
                        .build();
        TriageStore store =
                (TriageStore) EventingStore.wrap(raw, publishers, options, clock, () -> null);
        // Time passes only when a loop waits.
        EventRelay.Sleeper sleeper = clock::sleep;

        // 1. The publishers are down. 2. Reports arrive (and a status change).
        try (EventRelay first =
                EventRelay.builder(store, publishers, options)
                        .clock(clock)
                        .sleeper(sleeper)
                        .build()) {
            first.start();
            for (int i = 0; i < 5; i++) {
                store.save(EventingStoreTest.newReport());
            }
            UUID changed = raw.reports.keySet().iterator().next();
            store.setStatus(changed, FeedbackStatus.ADDRESSED, "done", null);
            // Wait until the outage has been met: every delivery tried and failed at least once.
            Waiting.until(
                    () ->
                            raw.deliveries().size() == 12
                                    && raw.deliveries().stream()
                                            .allMatch(
                                                    d ->
                                                            d.attempts() >= 1
                                                                    && d.lastError() != null),
                    WAIT);
            assertThat(hook.events).isEmpty();
            // 3. The relay stops (a deploy) ...
        }

        // ... and a new one starts. 4. The publishers come back.
        try (EventRelay second =
                EventRelay.builder(store, publishers, options)
                        .clock(clock)
                        .sleeper(sleeper)
                        .build()) {
            second.start();
            hook.down.set(false);
            desk.down.set(false);
            Waiting.until(() -> hook.events.size() >= 6 && desk.events.size() >= 6, WAIT);
            Waiting.until(() -> second.stats().get("hook").pending() == 0, WAIT);
        }

        // 5. Every event, exactly once per publisher, by id.
        UUID triaged =
                raw.deliveries().stream()
                        .filter(d -> d.entry().type().equals(ReportEventTypes.STATUS_CHANGED))
                        .findFirst()
                        .orElseThrow()
                        .entry()
                        .reportId();
        List<String> expected =
                Stream.concat(
                                raw.reports.keySet().stream()
                                        .map(
                                                id ->
                                                        ReportEvents.eventId(
                                                                id, ReportEventTypes.CREATED, 1)),
                                Stream.of(
                                        ReportEvents.eventId(
                                                triaged, ReportEventTypes.STATUS_CHANGED, 1)))
                        .toList();
        assertThat(hook.events)
                .extracting(OutboxEvent::id)
                .containsExactlyInAnyOrderElementsOf(expected);
        assertThat(desk.events)
                .extracting(OutboxEvent::id)
                .containsExactlyInAnyOrderElementsOf(expected);
    }
}
