package dev.earful.postgres;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.StoredFile;
import dev.earful.TriageStore;
import dev.earful.testing.TriageStoreContract;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * Against the PostgreSQL of ../docker-compose.test.yml (port 54329): the shared triage store
 * contract, the schema, table names, and rows shared with the TypeScript and .NET stores. Fails,
 * never skips, when the database is not running.
 */
class PostgresFeedbackStoreTest extends TriageStoreContract {
    private final PostgresTestDb db = new PostgresTestDb();
    private final DataSource dataSource = db.dataSource;

    private void sql(String statement) throws SQLException {
        db.sql(statement);
    }

    @AfterEach
    void dropTables() throws SQLException {
        db.dropAll();
        sql("DROP SCHEMA IF EXISTS earful_test CASCADE");
    }

    @Override
    protected TriageStore createStore() {
        PostgresFeedbackStore store = db.freshStore("feedback_test_");
        store.ensureSchema(); // idempotent
        return store;
    }

    @Test
    void writes_the_same_tables_as_the_other_implementations() {
        String ddl = new PostgresFeedbackStore(dataSource, "feedback_reports").schemaSql();
        assertThat(ddl)
                .contains("CREATE TABLE IF NOT EXISTS feedback_reports (")
                .contains("id uuid PRIMARY KEY")
                .contains("files jsonb NOT NULL DEFAULT '[]'::jsonb")
                .contains("status text NOT NULL DEFAULT 'new'")
                .contains("created_at timestamptz NOT NULL DEFAULT now()")
                .contains(
                        "CREATE INDEX IF NOT EXISTS feedback_reports_status_created_idx ON feedback_reports (status, created_at DESC)")
                .contains("ADD COLUMN IF NOT EXISTS status_change_count integer NOT NULL DEFAULT 0")
                .contains("CREATE TABLE IF NOT EXISTS feedback_outbox (")
                .contains(
                        "CREATE INDEX IF NOT EXISTS feedback_outbox_due_idx ON feedback_outbox (publisher, next_attempt_at) WHERE state = 'pending'")
                .contains("PRIMARY KEY (event_id, publisher)");
    }

    @Test
    void names_the_outbox_after_any_other_table_or_as_told() {
        assertThat(new PostgresFeedbackStore(dataSource, "acme_reports").schemaSql())
                .contains("CREATE TABLE IF NOT EXISTS acme_reports_outbox (")
                .contains("REFERENCES acme_reports (id)");
        assertThat(new PostgresFeedbackStore(dataSource, "feedback.reports").schemaSql())
                .contains("CREATE TABLE IF NOT EXISTS feedback.reports_outbox (")
                .contains("feedback_reports_outbox_due_idx ON feedback.reports_outbox");
        assertThat(
                        new PostgresFeedbackStore(dataSource, "feedback_reports", "app.events")
                                .schemaSql())
                .contains("CREATE TABLE IF NOT EXISTS app.events (");
        assertThatThrownBy(
                        () -> new PostgresFeedbackStore(dataSource, "feedback_reports", "x; DROP"))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void works_in_its_own_schema() throws SQLException {
        sql("CREATE SCHEMA earful_test");
        PostgresFeedbackStore store = new PostgresFeedbackStore(dataSource, "earful_test.reports");
        store.ensureSchema();
        FeedbackReport report = report("user-1", FeedbackStatus.NEW, Instant.now());
        store.save(report);
        assertThat(store.find(report.shortRef())).contains(report);
    }

    @Test
    void refuses_a_table_name_that_is_not_a_plain_identifier() {
        for (String bad : List.of("reports; DROP TABLE x", "a.b.c", "\"quoted\"", "1reports", "")) {
            assertThatThrownBy(() -> new PostgresFeedbackStore(dataSource, bad))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }

    /**
     * PostgreSQL prints jsonb with a space after every comma and colon ({@code [{"a": 1}, {"b":
     * 2}]}), so a report with more than one file comes back with whitespace between the array's
     * elements. One unreadable row used to fail the whole triage list.
     */
    @Test
    void reads_back_a_report_with_several_files() throws Exception {
        PostgresFeedbackStore store = (PostgresFeedbackStore) createStore();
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
        assertThat(PostgresFeedbackStore.parseFiles(json))
                .containsExactly(
                        new StoredFile("a/1.png", "image/png", 12),
                        new StoredFile("a/2.png", "image/png", 34));
    }

    @Test
    void reads_a_row_the_typescript_and_dotnet_stores_write() throws SQLException {
        PostgresFeedbackStore store = (PostgresFeedbackStore) createStore();
        String table = db.lastTable();
        UUID id = UUID.randomUUID();
        try (Connection c = dataSource.getConnection();
                PreparedStatement p =
                        c.prepareStatement(
                                "INSERT INTO "
                                        + table
                                        + " (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at)"
                                        + " VALUES (?, 'idea', 'From TypeScript', NULL, '/x', 'u-9', NULL, ?::jsonb, 'in_progress', '2026-11-07T10:00:00.123Z')")) {
            p.setObject(1, id);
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
    void writes_files_as_the_typescript_and_dotnet_stores_read_them() throws SQLException {
        PostgresFeedbackStore store = (PostgresFeedbackStore) createStore();
        String table = db.lastTable();
        FeedbackReport report = report(null, FeedbackStatus.NEW, Instant.now());
        store.save(report);
        try (Connection c = dataSource.getConnection();
                PreparedStatement p =
                        c.prepareStatement(
                                "SELECT files = ?::jsonb, created_at = ? FROM "
                                        + table
                                        + " WHERE id = ?")) {
            p.setString(
                    1,
                    "[{\"key\":\""
                            + report.id()
                            + "/1.png\",\"contentType\":\"image/png\",\"size\":64}]");
            p.setObject(
                    2,
                    java.time.OffsetDateTime.ofInstant(
                            report.createdAt(), java.time.ZoneOffset.UTC));
            p.setObject(3, report.id());
            try (ResultSet r = p.executeQuery()) {
                assertThat(r.next()).isTrue();
                assertThat(r.getBoolean(1)).as("files as [{key, contentType, size}]").isTrue();
                assertThat(r.getBoolean(2)).as("created_at as timestamptz").isTrue();
            }
        }
    }
}
