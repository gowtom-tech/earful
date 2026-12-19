package dev.earful.sqlite;

import dev.earful.OutboxStore;
import dev.earful.testing.OutboxStoreContract;
import java.nio.file.Path;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.io.TempDir;

/** The shared outbox contract on SQLite. */
class SqliteOutboxStoreTest extends OutboxStoreContract {
    @TempDir Path tempDir;

    private SqliteTestDb db;

    @BeforeEach
    void openDb() {
        db = new SqliteTestDb(tempDir);
    }

    @Override
    protected OutboxStore createStore() {
        return db.freshStore("ev_reports_");
    }
}
