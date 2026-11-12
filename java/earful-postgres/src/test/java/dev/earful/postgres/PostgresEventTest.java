package dev.earful.postgres;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.ClaimedDelivery;
import dev.earful.EventOptions;
import dev.earful.EventPublisher;
import dev.earful.EventRelay;
import dev.earful.EventingStore;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackService;
import dev.earful.FeedbackStatus;
import dev.earful.FeedbackStore;
import dev.earful.NotificationDispatcher;
import dev.earful.OutboxEntry;
import dev.earful.OutboxEvent;
import dev.earful.RawSubmission;
import dev.earful.ReportEventTypes;
import dev.earful.ReportEvents;
import dev.earful.StatusChange;
import dev.earful.SubmissionContext;
import dev.earful.SubmitResult;
import dev.earful.TriageStore;
import dev.earful.testing.MutableClock;
import dev.earful.testing.RecordingPublisher;
import dev.earful.testing.Waiting;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * The PostgreSQL outbox beyond the shared contract, as .NET's PostgresEventTests (and
 * packages/postgres/test/events.integration.test.ts) check it: atomicity, upgrading a table, exact
 * payload bytes, the shared schema, rows the TypeScript and .NET stores write, and concurrency.
 */
class PostgresEventTest {
    private static final Duration MINUTE = Duration.ofMinutes(1);
    private static final Duration WAIT = Duration.ofSeconds(20);
    private static final String OLD_TABLE =
            " (id uuid PRIMARY KEY, category text NOT NULL, message text NOT NULL, contact_email text,"
                    + " page text, reporter_id text, user_agent text,"
                    + " files jsonb NOT NULL DEFAULT '[]'::jsonb, status text NOT NULL DEFAULT 'new',"
                    + " created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz,"
                    + " resolution text)";

    private final PostgresTestDb db = new PostgresTestDb();

    @AfterEach
    void dropTables() throws SQLException {
        db.dropAll();
    }

    private static FeedbackReport report(@Nullable String reporterId) {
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

    private static OutboxEntry entry(
            FeedbackReport r,
            String publisher,
            @Nullable String payload,
            @Nullable Integer sequence) {
        String type = sequence == null ? ReportEventTypes.CREATED : ReportEventTypes.STATUS_CHANGED;
        return new OutboxEntry(
                ReportEvents.eventId(r.id(), type, sequence == null ? 1 : sequence),
                publisher,
                type,
                r.id(),
                payload == null ? "{}" : payload,
                Instant.now());
    }

    private static List<ClaimedDelivery> claimSoon(PostgresFeedbackStore store, String publisher) {
        return store.claimPending(publisher, 10, Instant.now().plusSeconds(1), MINUTE);
    }

    @Test
    void rolls_the_report_back_when_its_outbox_rows_cannot_be_written() {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        FeedbackReport r = report(null);
        // The same (event, publisher) twice breaks the outbox's primary key, inside one statement.
        List<OutboxEntry> twice =
                List.of(entry(r, "hook", null, null), entry(r, "hook", null, null));
        assertThatThrownBy(() -> store.saveWithEvents(r, twice))
                .isInstanceOf(RuntimeException.class);
        assertThat(store.find(r.id().toString())).isEmpty();
        assertThat(claimSoon(store, "hook")).isEmpty();
    }

    @Test
    void leaves_the_status_unchanged_when_its_outbox_rows_cannot_be_written() {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        FeedbackReport r = report(null);
        store.save(r);
        Function<StatusChange, List<OutboxEntry>> twice =
                c ->
                        List.of(
                                entry(r, "hook", null, c.sequence()),
                                entry(r, "hook", null, c.sequence()));
        assertThatThrownBy(
                        () ->
                                store.setStatusWithEvents(
                                        r.id(), FeedbackStatus.ADDRESSED, "x", twice))
                .isInstanceOf(RuntimeException.class);
        FeedbackReport found = store.find(r.id().toString()).orElseThrow();
        assertThat(found.status()).isEqualTo(FeedbackStatus.NEW);
        assertThat(found.resolution()).isNull();
    }

    @Test
    void still_removes_the_reporter_from_their_waiting_events_when_anonymizing_is_retried()
            throws SQLException {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        String table = db.lastTable();
        String reporterId = "user-" + UUID.randomUUID();
        FeedbackReport r = report(reporterId);
        String payload = ReportEvents.created(r, "https://shop.example", true, null);
        store.saveWithEvents(r, List.of(entry(r, "hook", payload, null)));

        // The outbox refuses the scrub on the first attempt.
        db.sql(
                "CREATE FUNCTION "
                        + table
                        + "_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;"
                        + " CREATE TRIGGER refuse BEFORE UPDATE ON "
                        + table
                        + "_outbox FOR EACH ROW EXECUTE FUNCTION "
                        + table
                        + "_refuse()");
        assertThatThrownBy(() -> store.anonymizeReporter(reporterId))
                .rootCause()
                .hasMessageContaining("refused");
        db.sql("DROP TRIGGER refuse ON " + table + "_outbox; DROP FUNCTION " + table + "_refuse()");

        assertThat(store.anonymizeReporter(reporterId).reports()).isEqualTo(1);
        List<ClaimedDelivery> claimed = claimSoon(store, "hook");
        assertThat(claimed).hasSize(1);
        assertThat(claimed.get(0).entry().payload())
                .isEqualTo(ReportEvents.anonymize(payload))
                .contains("\"reporterId\":null", "\"contactEmail\":null");
    }

    @Test
    void keeps_set_status_and_anonymize_working_on_a_table_the_events_migration_has_not_reached()
            throws SQLException {
        String table = db.uniqueTable("ev_unmigrated_");
        db.sql("CREATE TABLE " + table + OLD_TABLE);
        PostgresFeedbackStore store = new PostgresFeedbackStore(db.dataSource, table);
        FeedbackReport r = report("leaving");
        store.save(r);
        assertThat(store.setStatus(r.id(), FeedbackStatus.ADDRESSED, "fixed", null)).isTrue();
        FeedbackReport found = store.find(r.id().toString()).orElseThrow();
        assertThat(found.status()).isEqualTo(FeedbackStatus.ADDRESSED);
        assertThat(found.resolution()).isEqualTo("fixed");
        assertThat(store.anonymizeReporter("leaving").reports()).isEqualTo(1);
        assertThat(store.find(r.id().toString()).orElseThrow().reporterId()).isNull();
    }

    @Test
    void upgrades_a_table_made_before_events_existed() throws SQLException {
        String table = db.uniqueTable("ev_old_");
        db.sql("CREATE TABLE " + table + OLD_TABLE);
        UUID old = UUID.randomUUID();
        db.sql(
                "INSERT INTO "
                        + table
                        + " (id, category, message) VALUES ('"
                        + old
                        + "', 'bug', 'from before')");
        PostgresFeedbackStore store = new PostgresFeedbackStore(db.dataSource, table);
        store.ensureSchema();
        RecordingPublisher hook = new RecordingPublisher("hook");
        TriageStore eventing =
                (TriageStore)
                        EventingStore.wrap(
                                store,
                                List.of(hook),
                                EventOptions.builder("https://shop.example").build());
        assertThat(eventing.setStatus(old, FeedbackStatus.ADDRESSED, "fixed", null)).isTrue();
        assertThat(claimSoon(store, "hook"))
                .extracting(d -> d.entry().eventId())
                .containsExactly(ReportEvents.eventId(old, ReportEventTypes.STATUS_CHANGED, 1));
    }

    @Test
    void keeps_the_payload_bytes_exactly() throws Exception {
        Path golden =
                Path.of(System.getProperty("earful.contract"), "events/golden/report.created.json");
        String json = Files.readString(golden, StandardCharsets.UTF_8);
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        FeedbackReport r = report(null);
        store.saveWithEvents(r, List.of(entry(r, "hook", json, null)));
        List<ClaimedDelivery> claimed = claimSoon(store, "hook");
        assertThat(claimed).hasSize(1);
        assertThat(claimed.get(0).entry().payload()).isEqualTo(json);
    }

    @Test
    void writes_the_outbox_schema_the_typescript_and_dotnet_stores_write() throws SQLException {
        db.freshStore("ev_reports_");
        String table = db.lastTable();
        assertThat(
                        db.text(
                                "SELECT string_agg(column_name || ':' || data_type, ',' ORDER BY ordinal_position)"
                                        + " FROM information_schema.columns WHERE table_name = '"
                                        + table
                                        + "_outbox'"))
                .isEqualTo(
                        "event_id:text,publisher:text,report_id:uuid,type:text,payload:text,state:text,"
                                + "attempts:integer,next_attempt_at:timestamp with time zone,"
                                + "locked_until:timestamp with time zone,lease:text,"
                                + "created_at:timestamp with time zone,delivered_at:timestamp with time zone,"
                                + "dead_at:timestamp with time zone,last_error:text");
        assertThat(
                        db.scalar(
                                "SELECT count(*) FROM information_schema.columns WHERE table_name = '"
                                        + table
                                        + "' AND column_name = 'status_change_count'"))
                .isEqualTo(1);
    }

    @Test
    void claims_a_delivery_and_continues_the_numbering_the_typescript_and_dotnet_stores_wrote()
            throws SQLException {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        String table = db.lastTable();
        FeedbackReport r = report(null);
        store.save(r);
        // As the other stores write them: the deliveries as one JSON text parameter, times in
        // toISOString's form, and the report's change count kept with it.
        String id = ReportEvents.eventId(r.id(), ReportEventTypes.STATUS_CHANGED, 3);
        db.sql(
                "WITH u AS (UPDATE "
                        + table
                        + " SET status = 'addressed', status_change_count = 3 WHERE id = '"
                        + r.id()
                        + "' RETURNING id) INSERT INTO "
                        + table
                        + "_outbox (event_id, publisher, report_id, type, payload, next_attempt_at, created_at)"
                        + " SELECT e.event_id, e.publisher, u.id, e.type, e.payload, e.created_at, e.created_at"
                        + " FROM u, json_to_recordset('[{\"event_id\":\""
                        + id
                        + "\",\"publisher\":\"hook\",\"type\":\"dev.earful.report.status_changed.v1\","
                        + "\"payload\":\"{\\\"from\\\":\\\"dotnet\\\"}\",\"created_at\":\"2026-11-07T10:00:00.123Z\"}]'::text::json)"
                        + " AS e(event_id text, publisher text, type text, payload text, created_at timestamptz)");
        List<ClaimedDelivery> claimed = claimSoon(store, "hook");
        assertThat(claimed).hasSize(1);
        assertThat(claimed.get(0).entry())
                .isEqualTo(
                        new OutboxEntry(
                                id,
                                "hook",
                                ReportEventTypes.STATUS_CHANGED,
                                r.id(),
                                "{\"from\":\"dotnet\"}",
                                Instant.parse("2026-11-07T10:00:00.123Z")));
        List<Integer> sequences = new ArrayList<>();
        store.setStatusWithEvents(
                r.id(),
                FeedbackStatus.NEW,
                null,
                c -> {
                    sequences.add(c.sequence());
                    assertThat(c.previousStatus()).isEqualTo(FeedbackStatus.ADDRESSED);
                    return List.of(entry(r, "hook", null, c.sequence()));
                });
        assertThat(sequences).containsExactly(4);
    }

    @Test
    void numbers_concurrent_status_changes_one_after_another() throws Exception {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        FeedbackReport r = report(null);
        store.save(r);
        int changes = 8;
        CyclicBarrier together = new CyclicBarrier(changes);
        Set<Integer> written = ConcurrentHashMap.newKeySet();
        try (ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<Boolean>> results = new ArrayList<>();
            for (int i = 0; i < changes; i++) {
                String status = i % 2 == 0 ? FeedbackStatus.ADDRESSED : FeedbackStatus.NEW;
                results.add(
                        pool.submit(
                                () -> {
                                    together.await();
                                    return store.setStatusWithEvents(
                                            r.id(),
                                            status,
                                            null,
                                            c -> {
                                                written.add(c.sequence());
                                                return List.of(
                                                        entry(r, "hook", null, c.sequence()));
                                            });
                                }));
            }
            for (Future<Boolean> result : results) {
                assertThat(result.get()).isTrue();
            }
        }
        // Every change wrote its event under its own number, 1 to 8, none lost or doubled.
        assertThat(db.scalar("SELECT status_change_count FROM " + db.lastTable()))
                .isEqualTo(changes);
        assertThat(claimSoon(store, "hook"))
                .extracting(d -> d.entry().eventId())
                .containsExactlyInAnyOrderElementsOf(
                        java.util.stream.IntStream.rangeClosed(1, changes)
                                .mapToObj(
                                        n ->
                                                ReportEvents.eventId(
                                                        r.id(), ReportEventTypes.STATUS_CHANGED, n))
                                .toList());
        assertThat(written)
                .containsAll(java.util.stream.IntStream.rangeClosed(1, changes).boxed().toList());
    }

    @Test
    void lets_claims_race_on_one_table_without_handing_out_a_delivery_twice() throws Exception {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            FeedbackReport r = report(null);
            store.saveWithEvents(r, List.of(entry(r, "race", null, null)));
            ids.add(ReportEvents.eventId(r.id(), ReportEventTypes.CREATED, 1));
        }
        List<String> sent = java.util.Collections.synchronizedList(new ArrayList<>());
        Instant now = Instant.now().plusSeconds(1);
        try (ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor()) {
            List<Future<?>> relays = new ArrayList<>();
            for (int relay = 0; relay < 4; relay++) {
                relays.add(
                        pool.submit(
                                () -> {
                                    List<ClaimedDelivery> batch =
                                            store.claimPending("race", 5, now, MINUTE);
                                    while (!batch.isEmpty()) {
                                        for (ClaimedDelivery d : batch) {
                                            sent.add(d.entry().eventId());
                                            store.markDelivered(
                                                    d.entry().eventId(), "race", d.lease(), now);
                                        }
                                        batch = store.claimPending("race", 5, now, MINUTE);
                                    }
                                    return null;
                                }));
            }
            for (Future<?> relay : relays) {
                relay.get();
            }
        }
        assertThat(sent).containsExactlyInAnyOrderElementsOf(ids);
        assertThat(store.outboxStats("race").pending()).isZero();
    }

    @Test
    void refuses_a_status_this_version_does_not_know() {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        FeedbackReport r = report(null);
        store.save(r);
        assertThatThrownBy(() -> store.setStatus(r.id(), "closed", null, null))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> store.setStatusWithEvents(r.id(), "closed", null, c -> List.of()))
                .isInstanceOf(IllegalArgumentException.class);
    }

    /** Records what it is sent. */
    private record RacePublisher(List<String> sent) implements EventPublisher {
        @Override
        public String name() {
            return "race";
        }

        @Override
        public void publish(OutboxEvent event) {
            sent.add(event.id());
        }
    }

    @Test
    void lets_two_relays_race_on_one_table_without_sending_an_event_twice_within_its_lease()
            throws Exception {
        PostgresFeedbackStore store = db.freshStore("ev_reports_");
        RacePublisher publisher =
                new RacePublisher(java.util.Collections.synchronizedList(new ArrayList<>()));
        EventOptions options =
                EventOptions.builder("https://shop.example")
                        .batchSize(5)
                        .interval(Duration.ofMillis(5))
                        .build();
        FeedbackStore eventing = EventingStore.wrap(store, List.of(publisher), options);
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            FeedbackReport r = report(null);
            eventing.save(r);
            ids.add(ReportEvents.eventId(r.id(), ReportEventTypes.CREATED, 1));
        }
        MutableClock clock = new MutableClock(Instant.now());
        try (EventRelay a =
                        EventRelay.builder(store, List.of(publisher), options)
                                .clock(clock)
                                .sleeper(clock::sleep)
                                .build();
                EventRelay b =
                        EventRelay.builder(store, List.of(publisher), options)
                                .clock(clock)
                                .sleeper(clock::sleep)
                                .build()) {
            a.start();
            b.start();
            Waiting.until(() -> store.outboxStats("race").pending() == 0, WAIT);
        }
        assertThat(publisher.sent()).containsExactlyInAnyOrderElementsOf(ids);
    }

    @Test
    void
            delivers_every_event_exactly_once_per_publisher_across_a_relay_restart_while_the_targets_were_down()
                    throws Exception {
        RecordingPublisher hook = new RecordingPublisher("hook");
        RecordingPublisher desk = new RecordingPublisher("desk", true);
        hook.down.set(true);
        desk.down.set(true);
        List<RecordingPublisher> publishers = List.of(hook, desk);
        PostgresFeedbackStore raw = db.freshStore("ev_reports_");
        String table = db.lastTable();
        EventOptions options =
                EventOptions.builder("https://shop.example")
                        .interval(Duration.ofMillis(10))
                        .backoffBase(Duration.ofMillis(10))
                        .backoffMax(Duration.ofMillis(40))
                        // Out of reach: how many attempts fit in the outage depends on the machine.
                        .maxAttempts(1_000)
                        .build();
        MutableClock clock = new MutableClock(Instant.now());
        TriageStore store =
                (TriageStore) EventingStore.wrap(raw, publishers, options, clock, () -> null);
        FeedbackService service =
                FeedbackService.builder(store).dispatcher(NotificationDispatcher.INLINE).build();
        // Time passes only when a loop waits.
        EventRelay.Sleeper sleeper = clock::sleep;

        // 1. The targets are down. 2. Reports arrive, and one is triaged.
        List<UUID> ids = new ArrayList<>();
        try (EventRelay first =
                EventRelay.builder(store, publishers, options)
                        .clock(clock)
                        .sleeper(sleeper)
                        .build()) {
            first.start();
            for (int i = 0; i < 5; i++) {
                SubmitResult result =
                        service.submit(
                                new RawSubmission(
                                        "bug",
                                        "report " + i,
                                        "me@example.com",
                                        null,
                                        List.of(),
                                        null,
                                        null),
                                SubmissionContext.ANONYMOUS);
                ids.add(((SubmitResult.Accepted) result).id());
            }
            store.setStatus(ids.get(0), FeedbackStatus.ADDRESSED, "fixed", null);
            // Wait until the outage has been met: every delivery tried and failed at least once.
            Waiting.until(() -> untried(table) == 0, WAIT);
            assertThat(hook.events).isEmpty();
            // 3. The relay stops ...
        }

        // ... and a new one starts. 4. The targets come back.
        try (EventRelay second =
                EventRelay.builder(store, publishers, options)
                        .clock(clock)
                        .sleeper(sleeper)
                        .build()) {
            second.start();
            hook.down.set(false);
            desk.down.set(false);
            Waiting.until(
                    () ->
                            raw.outboxStats("hook").pending() == 0
                                    && raw.outboxStats("desk").pending() == 0,
                    WAIT);
        }

        // 5. Exactly once per publisher, by id.
        List<String> expected = new ArrayList<>();
        ids.forEach(id -> expected.add(ReportEvents.eventId(id, ReportEventTypes.CREATED, 1)));
        expected.add(ReportEvents.eventId(ids.get(0), ReportEventTypes.STATUS_CHANGED, 1));
        assertThat(hook.events)
                .extracting(OutboxEvent::id)
                .containsExactlyInAnyOrderElementsOf(expected);
        assertThat(desk.events)
                .extracting(OutboxEvent::id)
                .containsExactlyInAnyOrderElementsOf(expected);
        assertThat(created(desk).json()).contains("\"contactEmail\":\"me@example.com\"");
        assertThat(created(hook).json()).doesNotContain("me@example.com");
    }

    private long untried(String table) {
        try {
            return db.scalar(
                    "SELECT count(*) FROM "
                            + table
                            + "_outbox WHERE attempts = 0 OR last_error IS NULL");
        } catch (SQLException e) {
            throw new IllegalStateException(e);
        }
    }

    private static OutboxEvent created(RecordingPublisher publisher) {
        return publisher.events.stream()
                .filter(e -> e.type().equals(ReportEventTypes.CREATED))
                .findFirst()
                .orElseThrow();
    }
}
