package dev.earful.sqlite;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.StoredFile;
import dev.earful.TriageStore;
import dev.earful.testing.TriageStoreContract;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * The shared triage store contract on SQLite, plus schema, table names, fixed-width timestamp
 * formatting, and rows shared with the TypeScript and .NET SQLite stores.
 */
class SqliteFeedbackStoreTest extends TriageStoreContract {
    @TempDir Path tempDir;

    private SqliteTestDb db;

    @BeforeEach
    void openDb() {
        db = new SqliteTestDb(tempDir);
    }

    @Override
    protected TriageStore createStore() {
        SqliteFeedbackStore store = db.freshStore("feedback_test_");
        store.ensureSchema(); // idempotent
        return store;
    }

    @Test
    void writes_the_same_tables_as_the_other_implementations() {
        String ddl = new SqliteFeedbackStore(db.dataSource, "feedback_reports").schemaSql();
        assertThat(ddl)
                .contains("CREATE TABLE IF NOT EXISTS feedback_reports (")
                .contains("id TEXT PRIMARY KEY")
                .contains("files TEXT NOT NULL DEFAULT '[]'")
                .contains("status TEXT NOT NULL DEFAULT 'new'")
                .contains("status_change_count INTEGER NOT NULL DEFAULT 0")
                .contains(
                        "created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))")
                .contains(
                        "CREATE INDEX IF NOT EXISTS feedback_reports_status_created_idx ON feedback_reports (status, created_at DESC)")
                .contains("CREATE TABLE IF NOT EXISTS feedback_outbox (")
                .contains("locked_until TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'")
                .contains("PRIMARY KEY (event_id, publisher)")
                .contains(
                        "CREATE INDEX IF NOT EXISTS feedback_outbox_due_idx ON feedback_outbox (publisher, next_attempt_at) WHERE state = 'pending'");
    }

    @Test
    void names_the_outbox_after_any_other_table_or_as_told() {
        assertThat(new SqliteFeedbackStore(db.dataSource, "acme_reports").schemaSql())
                .contains("CREATE TABLE IF NOT EXISTS acme_reports_outbox (")
                .contains("REFERENCES acme_reports (id) ON DELETE CASCADE")
                .contains("acme_reports_outbox_due_idx ON acme_reports_outbox");
        assertThat(
                        new SqliteFeedbackStore(db.dataSource, "feedback_reports", "app_events")
                                .schemaSql())
                .contains("CREATE TABLE IF NOT EXISTS app_events (")
                .contains("app_events_due_idx ON app_events");
        assertThatThrownBy(
                        () -> new SqliteFeedbackStore(db.dataSource, "feedback_reports", "x; DROP"))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void refuses_a_table_name_that_is_not_a_plain_identifier() {
        for (String bad : List.of("reports; DROP TABLE x", "a.b", "\"quoted\"", "1reports", "")) {
            assertThatThrownBy(() -> new SqliteFeedbackStore(db.dataSource, bad))
                    .isInstanceOf(IllegalArgumentException.class);
            assertThatThrownBy(
                            () ->
                                    new SqliteFeedbackStore(
                                            db.dataSource,
                                            "feedback_reports",
                                            "feedback_outbox",
                                            bad))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void reads_back_a_report_with_several_files() {
        SqliteFeedbackStore store = (SqliteFeedbackStore) createStore();
        FeedbackReport one = report("user-7", FeedbackStatus.NEW, Instant.now());
        List<StoredFile> files =
                List.of(
                        new StoredFile(one.id() + "/1.jpg", "image/jpeg", 2500),
                        new StoredFile(one.id() + "/2.png", "image/png", 120),
                        new StoredFile(one.id() + "/3.webm", "video/webm", 2593));
        FeedbackReport report =
                new FeedbackReport(
                        one.id(),
                        one.category(),
                        one.message(),
                        one.contactEmail(),
                        one.page(),
                        one.reporterId(),
                        one.userAgent(),
                        files,
                        one.status(),
                        one.createdAt(),
                        null,
                        null);
        store.save(report);

        assertThat(store.find(report.shortRef())).contains(report);
        assertThat(store.list(null, 10)).containsExactly(report);
        assertThat(store.anonymizeReporter("user-7").fileKeys())
                .containsExactlyInAnyOrderElementsOf(files.stream().map(StoredFile::key).toList());
    }

    @Test
    void parses_file_arrays_with_whitespace_anywhere_json_allows_it() {
        String json =
                " [ { \"key\" : \"a/1.png\" , \"extra\" : { \"x\" : [ 1 , \"y, z\" ] , \"n\" : null } ,"
                        + " \"contentType\" : \"image/png\" , \"size\" : 12 } ,\n\t{ \"key\": \"a/2.png\","
                        + " \"contentType\": \"image/png\", \"size\": 34 } ] ";
        assertThat(SqliteSupport.parseFiles(json))
                .containsExactly(
                        new StoredFile("a/1.png", "image/png", 12),
                        new StoredFile("a/2.png", "image/png", 34));
    }

    @Test
    void formats_zero_millisecond_instants_with_trailing_zeros_for_lexicographical_sort()
            throws SQLException {
        SqliteFeedbackStore store = (SqliteFeedbackStore) createStore();
        String table = db.lastTable();
        Instant onTheSecond = Instant.parse("2026-11-07T10:00:00Z");
        Instant oneMilliLater = Instant.parse("2026-11-07T10:00:00.001Z");
        FeedbackReport first = report(null, FeedbackStatus.NEW, onTheSecond);
        FeedbackReport second = report(null, FeedbackStatus.NEW, oneMilliLater);
        store.save(first);
        store.save(second);

        assertThat(db.text("SELECT created_at FROM " + table + " WHERE id = '" + first.id() + "'"))
                .isEqualTo("2026-11-07T10:00:00.000Z");
        assertThat(store.list(null, 10))
                .extracting(FeedbackReport::id)
                .containsExactly(second.id(), first.id());
    }

    @Test
    void reads_a_row_the_typescript_and_dotnet_stores_write() throws SQLException {
        SqliteFeedbackStore store = (SqliteFeedbackStore) createStore();
        String table = db.lastTable();
        UUID id = UUID.randomUUID();
        try (Connection c = SqliteSupport.openConnection(db.dataSource);
                PreparedStatement p =
                        c.prepareStatement(
                                "INSERT INTO "
                                        + table
                                        + " (id, category, message, contact_email, page, reporter_id,"
                                        + " user_agent, files, status, created_at)"
                                        + " VALUES (?, 'idea', 'From TypeScript', NULL, '/x', 'u-9',"
                                        + " NULL, ?, 'in_progress', '2026-11-07T10:00:00.123Z')")) {
            p.setString(1, id.toString());
            p.setString(
                    2,
                    "[{\"key\":\""
                            + id
                            + "/1.webm\",\"contentType\":\"video/webm\",\"size\":98765}]");
            p.executeUpdate();
        }
        FeedbackReport read = store.find(id.toString()).orElseThrow();
        assertThat(read.category()).isEqualTo("idea");
        assertThat(read.message()).isEqualTo("From TypeScript");
        assertThat(read.page()).isEqualTo("/x");
        assertThat(read.reporterId()).isEqualTo("u-9");
        assertThat(read.contactEmail()).isNull();
        assertThat(read.status()).isEqualTo("in_progress");
        assertThat(read.createdAt()).isEqualTo(Instant.parse("2026-11-07T10:00:00.123Z"));
        assertThat(read.files())
                .containsExactly(new StoredFile(id + "/1.webm", "video/webm", 98765));
    }

    @Test
    void writes_files_and_timestamps_as_the_typescript_and_dotnet_stores_read_them()
            throws SQLException {
        SqliteFeedbackStore store = (SqliteFeedbackStore) createStore();
        String table = db.lastTable();
        FeedbackReport report =
                report(null, FeedbackStatus.NEW, Instant.parse("2026-11-07T10:00:00Z"));
        store.save(report);
        try (Connection c = SqliteSupport.openConnection(db.dataSource);
                PreparedStatement p =
                        c.prepareStatement(
                                "SELECT files, created_at FROM " + table + " WHERE id = ?")) {
            p.setString(1, report.id().toString());
            try (ResultSet r = p.executeQuery()) {
                assertThat(r.next()).isTrue();
                assertThat(r.getString(1))
                        .isEqualTo(
                                "[{\"key\":\""
                                        + report.id()
                                        + "/1.png\",\"contentType\":\"image/png\",\"size\":64}]");
                assertThat(r.getString(2)).isEqualTo("2026-11-07T10:00:00.000Z");
            }
        }
    }
}
