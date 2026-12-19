package dev.earful.sqlite;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.AcceptedFile;
import dev.earful.AnonymizeResult;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.FileKind;
import dev.earful.StoredFile;
import java.nio.file.Path;
import java.sql.SQLException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.stream.IntStream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Tests for {@link SqliteFileStore} and atomic file cleanup during reporter anonymization. */
class SqliteFileStoreTest {
    @TempDir Path tempDir;

    private SqliteTestDb db;

    @BeforeEach
    void openDb() {
        db = new SqliteTestDb(tempDir);
    }

    private static AcceptedFile file(FileKind kind, int index) {
        byte[] bytes = new byte[300];
        Arrays.fill(bytes, (byte) (index + 1));
        return new AcceptedFile(index, kind, bytes);
    }

    private static FeedbackReport report(UUID id, String reporterId, List<StoredFile> files) {
        return new FeedbackReport(
                id,
                "bug",
                "It broke",
                "me@example.com",
                "/checkout",
                reporterId,
                "Test/1.0",
                files,
                FeedbackStatus.NEW,
                Instant.now().truncatedTo(ChronoUnit.MILLIS),
                null,
                null);
    }

    @Test
    void writes_the_same_table_as_the_other_implementations() {
        String ddl = new SqliteFileStore(db.dataSource).schemaSql();
        assertThat(ddl)
                .contains("CREATE TABLE IF NOT EXISTS feedback_files (")
                .contains("key TEXT PRIMARY KEY")
                .contains("report_id TEXT NOT NULL")
                .contains("content_type TEXT NOT NULL")
                .contains("size INTEGER NOT NULL")
                .contains("bytes BLOB NOT NULL")
                .contains(
                        "created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))")
                .contains(
                        "CREATE INDEX IF NOT EXISTS feedback_files_report_id_idx ON feedback_files (report_id)");
    }

    @Test
    void stores_files_under_server_names_and_reads_and_deletes_them() {
        SqliteFileStore store = db.freshFileStore("files_test_");
        store.ensureSchema(); // idempotent
        UUID id = UUID.randomUUID();
        List<StoredFile> stored =
                store.save(id, List.of(file(FileKind.PNG, 0), file(FileKind.WEBM, 1)));
        assertThat(stored)
                .containsExactly(
                        new StoredFile(id + "/1.png", "image/png", 300),
                        new StoredFile(id + "/2.webm", "video/webm", 300));
        assertThat(store.read(id + "/1.png"))
                .hasValueSatisfying(b -> assertThat(b).isEqualTo(file(FileKind.PNG, 0).bytes()));
        assertThat(store.read(id + "/3.png")).isEmpty();

        store.delete(List.of(id + "/1.png", UUID.randomUUID() + "/1.png"));
        assertThat(store.read(id + "/1.png")).isEmpty();
        assertThat(store.read(id + "/2.webm")).isPresent();
        store.delete(List.of());
    }

    @Test
    void saves_an_empty_file_list_without_error() {
        SqliteFileStore store = db.freshFileStore("files_empty_");
        assertThat(store.save(UUID.randomUUID(), List.of())).isEmpty();
    }

    @Test
    void deletes_more_keys_than_one_batch_takes() {
        SqliteFileStore store = db.freshFileStore("files_batch_");
        UUID id = UUID.randomUUID();
        store.save(id, List.of(file(FileKind.PNG, 0)));
        List<String> keys =
                new ArrayList<>(
                        IntStream.rangeClosed(2, 1_201)
                                .mapToObj(n -> id + "/" + n + ".png")
                                .toList());
        keys.add(id + "/1.png");
        store.delete(keys);
        assertThat(store.read(id + "/1.png")).isEmpty();
    }

    @Test
    void refuses_a_table_name_that_is_not_a_plain_identifier() {
        for (String bad : List.of("files; DROP TABLE x", "a.b", "\"quoted\"", "1files", "")) {
            assertThatThrownBy(() -> new SqliteFileStore(db.dataSource, bad))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void anonymizing_a_reporter_deletes_their_files_atomically_when_files_table_is_configured()
            throws SQLException {
        String reportsTable = db.uniqueTable("reports_atomic_");
        String outboxTable = reportsTable + "_outbox";
        String filesTable = db.uniqueTable("files_atomic_");

        SqliteFileStore fileStore = new SqliteFileStore(db.dataSource, filesTable);
        fileStore.ensureSchema();
        SqliteFeedbackStore feedbackStore =
                new SqliteFeedbackStore(db.dataSource, reportsTable, outboxTable, filesTable);
        feedbackStore.ensureSchema();

        UUID mineId = UUID.randomUUID();
        UUID theirsId = UUID.randomUUID();
        List<StoredFile> mineFiles = fileStore.save(mineId, List.of(file(FileKind.PNG, 0)));
        List<StoredFile> theirsFiles = fileStore.save(theirsId, List.of(file(FileKind.JPEG, 1)));
        feedbackStore.save(report(mineId, "user-1", mineFiles));
        feedbackStore.save(report(theirsId, "user-2", theirsFiles));

        AnonymizeResult result = feedbackStore.anonymizeReporter("user-1");
        assertThat(result.reports()).isEqualTo(1);
        assertThat(result.fileKeys()).containsExactly(mineId + "/1.png");
        assertThat(fileStore.read(mineId + "/1.png")).isEmpty();
        assertThat(fileStore.read(theirsId + "/1.jpg")).isPresent();

        // A failure while deleting files rolls back the report anonymization as well.
        UUID retryId = UUID.randomUUID();
        List<StoredFile> retryFiles = fileStore.save(retryId, List.of(file(FileKind.PNG, 2)));
        feedbackStore.save(report(retryId, "user-3", retryFiles));
        db.sql(
                "CREATE TRIGGER refuse_file_delete BEFORE DELETE ON "
                        + filesTable
                        + " BEGIN SELECT RAISE(ABORT, 'files refused'); END");
        assertThatThrownBy(() -> feedbackStore.anonymizeReporter("user-3"))
                .rootCause()
                .hasMessageContaining("files refused");
        assertThat(feedbackStore.find(retryId.toString()).orElseThrow().reporterId())
                .isEqualTo("user-3");
        assertThat(fileStore.read(retryId + "/1.png")).isPresent();

        db.sql("DROP TRIGGER refuse_file_delete");
        assertThat(feedbackStore.anonymizeReporter("user-3").reports()).isEqualTo(1);
        assertThat(feedbackStore.find(retryId.toString()).orElseThrow().reporterId()).isNull();
        assertThat(fileStore.read(retryId + "/1.png")).isEmpty();
    }
}
