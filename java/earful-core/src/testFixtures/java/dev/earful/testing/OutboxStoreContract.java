package dev.earful.testing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.ClaimedDelivery;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.OutboxEntry;
import dev.earful.OutboxStats;
import dev.earful.OutboxStore;
import dev.earful.RedriveFilter;
import dev.earful.ReportEventTypes;
import dev.earful.ReportEvents;
import dev.earful.StatusChange;
import dev.earful.StoredFile;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CyclicBarrier;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;

/**
 * The outbox behaviour every store must have, the same cases as .NET's OutboxStoreTests (and
 * packages/test-support/src/outbox.ts): extend it and return a fresh store from {@link
 * #createStore()}.
 */
public abstract class OutboxStoreContract {
    private static final Instant T0 = Instant.parse("2026-11-08T10:00:00Z");
    private static final Duration MINUTE = Duration.ofMinutes(1);
    private static final Duration SECOND = Duration.ofSeconds(1);

    /** A new, empty store. */
    protected abstract OutboxStore createStore() throws Exception;

    private static Instant at(long ms) {
        return T0.plusMillis(ms);
    }

    /** A report as a store receives it; times in milliseconds, which every database keeps. */
    protected static FeedbackReport newReport(@Nullable String reporterId) {
        return new FeedbackReport(
                UUID.randomUUID(),
                "bug",
                "It broke",
                "me@example.com",
                "/checkout",
                reporterId,
                null,
                List.of(),
                FeedbackStatus.NEW,
                Instant.now().truncatedTo(ChronoUnit.MILLIS),
                null,
                null);
    }

    private static FeedbackReport newReport() {
        return newReport(null);
    }

    private static FeedbackReport withFiles(FeedbackReport r, List<StoredFile> files) {
        return new FeedbackReport(
                r.id(),
                r.category(),
                r.message(),
                r.contactEmail(),
                r.page(),
                r.reporterId(),
                r.userAgent(),
                files,
                r.status(),
                r.createdAt(),
                r.resolvedAt(),
                r.resolution());
    }

    /** A created delivery for {@code publisher}, written at T0, with a stand-in payload. */
    protected static OutboxEntry entry(FeedbackReport r, String publisher) {
        return entry(r, publisher, T0, null, null);
    }

    /**
     * A delivery: created, or the status change {@code statusSequence}; the payload defaults to
     * {@code {"id":"<event id>"}}.
     */
    protected static OutboxEntry entry(
            FeedbackReport r,
            String publisher,
            Instant createdAt,
            @Nullable Integer statusSequence,
            @Nullable String payload) {
        String type =
                statusSequence == null ? ReportEventTypes.CREATED : ReportEventTypes.STATUS_CHANGED;
        String id = ReportEvents.eventId(r.id(), type, statusSequence == null ? 1 : statusSequence);
        return new OutboxEntry(
                id,
                publisher,
                type,
                r.id(),
                payload == null ? "{\"id\":\"" + id + "\"}" : payload,
                createdAt);
    }

    private static List<Integer> attempts(List<ClaimedDelivery> claimed) {
        return claimed.stream().map(ClaimedDelivery::attempts).toList();
    }

    @Test
    void saves_the_report_and_one_delivery_per_publisher() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of(entry(r, "a"), entry(r, "b")));
        assertThat(store.find(r.id().toString()).map(FeedbackReport::id)).contains(r.id());
        List<ClaimedDelivery> a = store.claimPending("a", 10, at(0), MINUTE);
        assertThat(a).hasSize(1);
        assertThat(a.get(0).entry()).isEqualTo(entry(r, "a"));
        assertThat(a.get(0).attempts()).isEqualTo(1);
        assertThat(a.get(0).lease()).isNotEmpty();
        assertThat(store.claimPending("b", 10, at(0), MINUTE)).hasSize(1);
        assertThat(store.claimPending("c", 10, at(0), MINUTE)).isEmpty();
    }

    @Test
    void writes_neither_when_the_report_is_refused() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of());
        FeedbackReport again =
                new FeedbackReport(
                        r.id(),
                        r.category(),
                        "again",
                        r.contactEmail(),
                        r.page(),
                        r.reporterId(),
                        r.userAgent(),
                        r.files(),
                        r.status(),
                        r.createdAt(),
                        null,
                        null);
        assertThatThrownBy(() -> store.saveWithEvents(again, List.of(entry(r, "dup"))))
                .isInstanceOf(RuntimeException.class);
        assertThat(store.claimPending("dup", 10, at(0), MINUTE)).isEmpty();
        assertThat(store.find(r.id().toString()).orElseThrow().message()).isEqualTo("It broke");
    }

    @Test
    void does_not_hand_out_a_leased_delivery_until_the_lease_runs_out() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of(entry(r, "lease")));
        assertThat(store.claimPending("lease", 10, at(0), MINUTE)).hasSize(1);
        assertThat(store.claimPending("lease", 10, at(59_000), MINUTE)).isEmpty();
        assertThat(attempts(store.claimPending("lease", 10, at(60_000), MINUTE)))
                .containsExactly(2);
    }

    @Test
    void records_an_outcome_only_under_the_lease_that_claimed_the_delivery() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of(entry(r, "owner")));
        List<ClaimedDelivery> first = store.claimPending("owner", 10, at(0), SECOND);
        assertThat(first).hasSize(1);
        ClaimedDelivery old = first.get(0);

        // The first lease runs out and another relay claims the delivery.
        List<ClaimedDelivery> second = store.claimPending("owner", 10, at(2_000), MINUTE);
        assertThat(second).hasSize(1);
        ClaimedDelivery mine = second.get(0);
        assertThat(mine.lease()).isNotEqualTo(old.lease());
        String id = old.entry().eventId();
        assertThat(store.markDelivered(id, "owner", old.lease(), at(2_001))).isFalse();
        assertThat(store.markFailed(id, "owner", old.lease(), "late", at(2_001))).isFalse();
        assertThat(store.markDead(id, "owner", old.lease(), "late", at(2_001))).isFalse();
        assertThat(store.release(id, "owner", old.lease())).isFalse();

        // Still leased to the second claim, which records the outcome.
        assertThat(store.claimPending("owner", 10, at(3_000), MINUTE)).isEmpty();
        assertThat(store.markDelivered(id, "owner", mine.lease(), at(3_000))).isTrue();
        assertThat(store.outboxStats("owner")).isEqualTo(new OutboxStats(0, 0, null));
    }

    @Test
    void hands_a_leased_delivery_back_unsent_due_at_once_without_counting_the_attempt()
            throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of(entry(r, "back")));
        ClaimedDelivery first = store.claimPending("back", 10, at(0), MINUTE).get(0);
        String id = first.entry().eventId();
        assertThat(store.markFailed(id, "back", first.lease(), "HTTP 500", at(10_000))).isTrue();
        List<ClaimedDelivery> again = store.claimPending("back", 10, at(10_000), MINUTE);
        assertThat(again).hasSize(1);
        ClaimedDelivery second = again.get(0);
        assertThat(second.attempts()).isEqualTo(2);
        assertThat(store.release(id, "back", second.lease())).isTrue();
        assertThat(store.release(id, "back", second.lease())).isFalse();
        assertThat(attempts(store.claimPending("back", 10, at(10_001), MINUTE))).containsExactly(2);
    }

    @Test
    void hands_each_delivery_to_only_one_of_two_concurrent_claims() throws Exception {
        OutboxStore store = createStore();
        for (int i = 0; i < 6; i++) {
            FeedbackReport r = newReport();
            store.saveWithEvents(r, List.of(entry(r, "race")));
        }
        CyclicBarrier together = new CyclicBarrier(2);
        List<CompletableFuture<List<ClaimedDelivery>>> claims = new ArrayList<>();
        for (int i = 0; i < 2; i++) {
            claims.add(
                    CompletableFuture.supplyAsync(
                            () -> {
                                try {
                                    together.await();
                                } catch (Exception e) {
                                    throw new IllegalStateException(e);
                                }
                                return store.claimPending("race", 6, at(0), MINUTE);
                            }));
        }
        List<String> ids =
                claims.stream()
                        .flatMap(c -> c.join().stream())
                        .map(d -> d.entry().eventId())
                        .toList();
        assertThat(ids).hasSize(6).doesNotHaveDuplicates();
    }

    @Test
    void respects_the_limit_oldest_first() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport older = newReport();
        FeedbackReport newer = newReport();
        store.saveWithEvents(newer, List.of(entry(newer, "limit", at(5), null, null)));
        store.saveWithEvents(older, List.of(entry(older, "limit", at(1), null, null)));
        assertThat(store.claimPending("limit", 1, at(10), MINUTE))
                .extracting(d -> d.entry().reportId())
                .containsExactly(older.id());
    }

    @Test
    void does_not_hand_out_a_delivered_event_again() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of(entry(r, "done")));
        ClaimedDelivery d = store.claimPending("done", 10, at(0), SECOND).get(0);
        assertThat(store.markDelivered(d.entry().eventId(), "done", d.lease(), at(10))).isTrue();
        assertThat(store.claimPending("done", 10, at(5_000), SECOND)).isEmpty();
        assertThat(store.outboxStats("done")).isEqualTo(new OutboxStats(0, 0, null));
    }

    @Test
    void purges_only_deliveries_delivered_before_the_cutoff() throws Exception {
        OutboxStore store = createStore();
        String publisher = "purge-" + UUID.randomUUID().toString().replace("-", "");
        FeedbackReport early = newReport();
        FeedbackReport late = newReport();
        FeedbackReport waiting = newReport();
        FeedbackReport dead = newReport();
        for (FeedbackReport r : List.of(early, late, waiting, dead)) {
            store.saveWithEvents(r, List.of(entry(r, publisher)));
        }
        Map<UUID, String> lease =
                store.claimPending(publisher, 10, at(0), MINUTE).stream()
                        .collect(
                                Collectors.toMap(
                                        d -> d.entry().reportId(), ClaimedDelivery::lease));
        Function<FeedbackReport, String> id = r -> entry(r, publisher).eventId();
        store.markDelivered(id.apply(early), publisher, lease.get(early.id()), at(1_000));
        store.markDelivered(id.apply(late), publisher, lease.get(late.id()), at(3_000));
        store.markDead(id.apply(dead), publisher, lease.get(dead.id()), "gave up", at(1_000));
        store.release(id.apply(waiting), publisher, lease.get(waiting.id()));

        // Delivered exactly at the cutoff stays.
        assertThat(store.purgeDelivered(at(3_000))).isEqualTo(1);
        assertThat(store.purgeDelivered(at(3_000))).isZero();
        assertThat(store.outboxStats(publisher)).isEqualTo(new OutboxStats(1, 1, T0));
        // The dead one is still there.
        assertThat(store.redrive(RedriveFilter.publisher(publisher), at(5_000))).isEqualTo(1);
        assertThat(store.purgeDelivered(at(3_001))).isEqualTo(1);
        assertThat(store.claimPending(publisher, 10, at(5_000), MINUTE))
                .extracting(d -> d.entry().reportId())
                .containsExactlyInAnyOrder(waiting.id(), dead.id());
        // Purging events never removes reports.
        assertThat(store.find(early.id().toString()).map(FeedbackReport::id)).contains(early.id());
    }

    @Test
    void releases_a_failed_delivery_and_retries_it_when_due() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of(entry(r, "retry")));
        ClaimedDelivery d = store.claimPending("retry", 10, at(0), MINUTE).get(0);
        assertThat(
                        store.markFailed(
                                d.entry().eventId(), "retry", d.lease(), "HTTP 500", at(30_000)))
                .isTrue();
        assertThat(store.claimPending("retry", 10, at(29_000), MINUTE)).isEmpty();
        assertThat(attempts(store.claimPending("retry", 10, at(30_000), MINUTE)))
                .containsExactly(2);
    }

    @Test
    void keeps_dead_deliveries_until_re_driven_then_retries_them_afresh() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        FeedbackReport s = newReport();
        store.saveWithEvents(r, List.of(entry(r, "dead")));
        store.saveWithEvents(s, List.of(entry(s, "dead")));
        for (ClaimedDelivery d : store.claimPending("dead", 10, at(0), MINUTE)) {
            store.markDead(d.entry().eventId(), "dead", d.lease(), "gave up", at(1));
        }
        assertThat(store.claimPending("dead", 10, at(120_000), MINUTE)).isEmpty();
        assertThat(store.outboxStats("dead")).isEqualTo(new OutboxStats(0, 2, null));

        RedriveFilter one = new RedriveFilter("dead", entry(r, "dead").eventId());
        assertThat(store.redrive(one, at(200_000))).isEqualTo(1);
        OutboxStats stats = store.outboxStats("dead");
        assertThat(stats.pending()).isEqualTo(1);
        assertThat(stats.dead()).isEqualTo(1);
        assertThat(store.redrive(RedriveFilter.publisher("elsewhere"), at(200_000))).isZero();
        assertThat(store.redrive(RedriveFilter.publisher("dead"), at(200_000))).isEqualTo(1);
        assertThat(attempts(store.claimPending("dead", 10, at(200_000), MINUTE)))
                .containsExactly(1, 1);
    }

    @Test
    void counts_pending_deliveries_and_the_oldest_per_publisher() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport a = newReport();
        FeedbackReport b = newReport();
        store.saveWithEvents(
                a, List.of(entry(a, "stats", at(1_000), null, null), entry(a, "other")));
        store.saveWithEvents(b, List.of(entry(b, "stats", at(2_000), null, null)));
        // Leased is still pending.
        store.claimPending("stats", 1, at(5_000), MINUTE);
        assertThat(store.outboxStats("stats")).isEqualTo(new OutboxStats(2, 0, at(1_000)));
    }

    @Test
    void sets_the_status_with_its_deliveries_numbering_changes_from_one() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of());
        List<String> seen = new ArrayList<>();
        Function<StatusChange, List<OutboxEntry>> write =
                change -> {
                    seen.add(
                            change.sequence()
                                    + " "
                                    + change.previousStatus()
                                    + " "
                                    + change.status());
                    assertThat(change.reportId()).isEqualTo(r.id());
                    return List.of(entry(r, "status", T0, change.sequence(), null));
                };
        assertThat(store.setStatusWithEvents(r.id(), FeedbackStatus.ADDRESSED, "fixed", write))
                .isTrue();
        assertThat(
                        store.setStatusWithEvents(
                                r.id(), FeedbackStatus.ADDRESSED, "fixed", c -> List.of()))
                .isTrue();
        assertThat(store.setStatusWithEvents(r.id(), FeedbackStatus.NEW, null, write)).isTrue();
        assertThat(seen).containsExactly("1 new addressed", "2 addressed new");
        assertThat(store.claimPending("status", 10, at(0), MINUTE))
                .extracting(d -> d.entry().eventId().substring(d.entry().eventId().length() - 1))
                .containsExactly("1", "2");
        FeedbackReport found = store.find(r.id().toString()).orElseThrow();
        assertThat(found.status()).isEqualTo(FeedbackStatus.NEW);
        assertThat(found.resolution()).isNull();
        assertThat(found.resolvedAt()).isNull();
        assertThat(
                        store.setStatusWithEvents(
                                UUID.randomUUID(), FeedbackStatus.DISMISSED, null, write))
                .isFalse();
    }

    @Test
    void stores_the_change_time_as_the_resolution_time() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of());
        List<Instant> changedAt = new ArrayList<>();
        store.setStatusWithEvents(
                r.id(),
                FeedbackStatus.DISMISSED,
                "spam",
                change -> {
                    changedAt.add(change.changedAt());
                    return List.of();
                });
        assertThat(changedAt).hasSize(1);
        Instant resolvedAt = store.find(r.id().toString()).orElseThrow().resolvedAt();
        assertThat(resolvedAt).isNotNull();
        assertThat(resolvedAt.toEpochMilli()).isEqualTo(changedAt.get(0).toEpochMilli());
    }

    @Test
    void leaves_an_in_progress_report_unresolved() throws Exception {
        OutboxStore store = createStore();
        FeedbackReport r = newReport();
        store.saveWithEvents(r, List.of());
        store.setStatusWithEvents(
                r.id(), FeedbackStatus.DECLINED, "not worth doing", c -> List.of());
        assertThat(store.find(r.id().toString()).orElseThrow().resolvedAt()).isNotNull();
        store.setStatusWithEvents(r.id(), FeedbackStatus.IN_PROGRESS, null, c -> List.of());
        FeedbackReport found = store.find(r.id().toString()).orElseThrow();
        assertThat(found.status()).isEqualTo("in_progress");
        assertThat(found.resolvedAt()).isNull();
    }

    @Test
    void knows_every_status_and_which_ones_are_open() {
        assertThat(FeedbackStatus.ALL)
                .containsExactly("new", "in_progress", "addressed", "declined", "dismissed");
        assertThat(FeedbackStatus.ALL).allMatch(FeedbackStatus::isValid);
        assertThat(FeedbackStatus.isValid("closed")).isFalse();
        assertThat(FeedbackStatus.ALL.stream().filter(FeedbackStatus::isOpen))
                .containsExactly("new", "in_progress");
    }

    @Test
    void removes_what_identifies_the_reporter_from_their_waiting_events() throws Exception {
        OutboxStore store = createStore();
        String reporterId = "user-" + UUID.randomUUID();
        FeedbackReport mine =
                withFiles(
                        newReport(reporterId), List.of(new StoredFile("k/1.png", "image/png", 1)));
        FeedbackReport other = newReport("someone-else");
        for (FeedbackReport r : List.of(mine, other)) {
            String payload = ReportEvents.created(r, "https://shop.example", true, null);
            store.saveWithEvents(r, List.of(entry(r, "anon", T0, null, payload)));
        }
        store.anonymizeReporter(reporterId);
        Map<UUID, String> payloads =
                store.claimPending("anon", 10, at(0), MINUTE).stream()
                        .collect(
                                Collectors.toMap(
                                        d -> d.entry().reportId(), d -> d.entry().payload()));
        assertThat(payloads.get(mine.id()))
                .contains("\"reporterId\":null", "\"contactEmail\":null", "\"files\":[]")
                .doesNotContain(reporterId, "me@example.com", "k/1.png");
        // Someone else's event keeps every byte, their reporter id and reply email included.
        assertThat(payloads.get(other.id()))
                .isEqualTo(ReportEvents.created(other, "https://shop.example", true, null))
                .contains("\"reporterId\":\"someone-else\"");
    }
}
