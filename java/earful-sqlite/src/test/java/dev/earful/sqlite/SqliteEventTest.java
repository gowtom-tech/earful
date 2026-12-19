package dev.earful.sqlite;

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
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.function.Function;
import java.util.stream.IntStream;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The SQLite outbox beyond the shared contract: atomicity, trigger-failure retry on anonymize,
 * unmigrated tables, upgrading older tables, golden payload bytes, schema compatibility, and
 * concurrent relays.
 */
class SqliteEventTest {
    private static final Duration MINUTE = Duration.ofMinutes(1);
    private static final Duration WAIT = Duration.ofSeconds(20);
    private static final String OLD_TABLE =
            " (id TEXT PRIMARY KEY, category TEXT NOT NULL, message TEXT NOT NULL,"
                    + " contact_email TEXT, page TEXT, reporter_id TEXT, user_agent TEXT,"
                    + " files TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'new',"
                    + " created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),"
                    + " resolved_at TEXT, resolution TEXT)";

    @TempDir Path tempDir;

    private SqliteTestDb db;

    @BeforeEach
    void openDb() {
        db = new SqliteTestDb(tempDir);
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
                Instant.now().truncatedTo(ChronoUnit.MILLIS));
    }

    private static List<ClaimedDelivery> claimSoon(SqliteFeedbackStore store, String publisher) {
        return store.claimPending(publisher, 10, Instant.now().plusSeconds(1), MINUTE);
    }

    @Test
    void rolls_the_report_back_when_its_outbox_rows_cannot_be_written() {
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
        FeedbackReport r = report(null);
        // The same (event, publisher) twice breaks the outbox's primary key inside the transaction.
        List<OutboxEntry> twice =
                List.of(entry(r, "hook", null, null), entry(r, "hook", null, null));
        assertThatThrownBy(() -> store.saveWithEvents(r, twice))
                .isInstanceOf(RuntimeException.class);
        assertThat(store.find(r.id().toString())).isEmpty();
        assertThat(claimSoon(store, "hook")).isEmpty();
    }

    @Test
    void leaves_the_status_unchanged_when_its_outbox_rows_cannot_be_written() {
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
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
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
        String table = db.lastTable();
        String reporterId = "user-" + UUID.randomUUID();
        FeedbackReport r = report(reporterId);
        String payload = ReportEvents.created(r, "https://shop.example", true, null);
        store.saveWithEvents(r, List.of(entry(r, "hook", payload, null)));

        // The outbox refuses the scrub on the first attempt.
        db.sql(
                "CREATE TRIGGER refuse BEFORE UPDATE ON "
                        + table
                        + "_outbox BEGIN SELECT RAISE(ABORT, 'refused'); END");
        assertThatThrownBy(() -> store.anonymizeReporter(reporterId))
                .rootCause()
                .hasMessageContaining("refused");
        // The report must still carry the reporter id so a retry can find both report and events.
        assertThat(store.find(r.id().toString()).orElseThrow().reporterId()).isEqualTo(reporterId);

        db.sql("DROP TRIGGER refuse");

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
        SqliteFeedbackStore store = new SqliteFeedbackStore(db.dataSource, table);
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
        SqliteFeedbackStore store = new SqliteFeedbackStore(db.dataSource, table);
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
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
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
        List<String> outboxColumns = new ArrayList<>();
        try (Connection c = SqliteSupport.openConnection(db.dataSource);
                Statement s = c.createStatement();
                ResultSet rs = s.executeQuery("PRAGMA table_info(" + table + "_outbox)")) {
            while (rs.next()) {
                outboxColumns.add(rs.getString("name") + ":" + rs.getString("type"));
            }
        }
        assertThat(String.join(",", outboxColumns))
                .isEqualTo(
                        "event_id:TEXT,publisher:TEXT,report_id:TEXT,type:TEXT,payload:TEXT,"
                                + "state:TEXT,attempts:INTEGER,next_attempt_at:TEXT,"
                                + "locked_until:TEXT,lease:TEXT,created_at:TEXT,"
                                + "delivered_at:TEXT,dead_at:TEXT,last_error:TEXT");
        assertThat(
                        db.scalar(
                                "SELECT count(*) FROM pragma_table_info('"
                                        + table
                                        + "') WHERE name = 'status_change_count'"))
                .isEqualTo(1);
    }

    @Test
    void claims_a_delivery_and_continues_the_numbering_the_typescript_and_dotnet_stores_wrote()
            throws SQLException {
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
        String table = db.lastTable();
        FeedbackReport r = report(null);
        store.save(r);
        String id = ReportEvents.eventId(r.id(), ReportEventTypes.STATUS_CHANGED, 3);
        db.sql(
                "UPDATE "
                        + table
                        + " SET status = 'addressed', status_change_count = 3 WHERE id = '"
                        + r.id()
                        + "'");
        db.sql(
                "INSERT INTO "
                        + table
                        + "_outbox (event_id, publisher, report_id, type, payload,"
                        + " next_attempt_at, created_at) VALUES ('"
                        + id
                        + "', 'hook', '"
                        + r.id()
                        + "', 'dev.earful.report.status_changed.v1', '{\"from\":\"dotnet\"}',"
                        + " '2026-11-07T10:00:00.123Z', '2026-11-07T10:00:00.123Z')");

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
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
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
        assertThat(db.scalar("SELECT status_change_count FROM " + db.lastTable()))
                .isEqualTo(changes);
        assertThat(claimSoon(store, "hook"))
                .extracting(d -> d.entry().eventId())
                .containsExactlyInAnyOrderElementsOf(
                        IntStream.rangeClosed(1, changes)
                                .mapToObj(
                                        n ->
                                                ReportEvents.eventId(
                                                        r.id(), ReportEventTypes.STATUS_CHANGED, n))
                                .toList());
        assertThat(written).containsAll(IntStream.rangeClosed(1, changes).boxed().toList());
    }

    @Test
    void lets_claims_race_on_one_table_without_handing_out_a_delivery_twice() throws Exception {
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            FeedbackReport r = report(null);
            store.saveWithEvents(r, List.of(entry(r, "race", null, null)));
            ids.add(ReportEvents.eventId(r.id(), ReportEventTypes.CREATED, 1));
        }
        List<String> sent = Collections.synchronizedList(new ArrayList<>());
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
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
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
        SqliteFeedbackStore store = db.freshStore("ev_reports_");
        RacePublisher publisher =
                new RacePublisher(Collections.synchronizedList(new ArrayList<>()));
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
        SqliteFeedbackStore raw = db.freshStore("ev_reports_");
        String table = db.lastTable();
        EventOptions options =
                EventOptions.builder("https://shop.example")
                        .interval(Duration.ofMillis(10))
                        .backoffBase(Duration.ofMillis(10))
                        .backoffMax(Duration.ofMillis(40))
                        .maxAttempts(1_000)
                        .build();
        MutableClock clock = new MutableClock(Instant.now());
        TriageStore store =
                (TriageStore) EventingStore.wrap(raw, publishers, options, clock, () -> null);
        FeedbackService service =
                FeedbackService.builder(store).dispatcher(NotificationDispatcher.INLINE).build();
        EventRelay.Sleeper sleeper = clock::sleep;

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
            Waiting.until(() -> untried(table) == 0, WAIT);
            assertThat(hook.events).isEmpty();
        }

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
