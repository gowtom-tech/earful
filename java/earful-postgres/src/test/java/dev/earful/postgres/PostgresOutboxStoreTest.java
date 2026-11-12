package dev.earful.postgres;

import dev.earful.OutboxStore;
import dev.earful.testing.OutboxStoreContract;
import java.sql.SQLException;
import org.junit.jupiter.api.AfterEach;

/** The shared outbox contract on PostgreSQL, as .NET's PostgresOutboxStoreTests runs it. */
class PostgresOutboxStoreTest extends OutboxStoreContract {
    private final PostgresTestDb db = new PostgresTestDb();

    @AfterEach
    void dropTables() throws SQLException {
        db.dropAll();
    }

    @Override
    protected OutboxStore createStore() {
        return db.freshStore("ev_reports_");
    }
}
