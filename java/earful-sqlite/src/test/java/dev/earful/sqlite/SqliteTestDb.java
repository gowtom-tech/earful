package dev.earful.sqlite;

import java.nio.file.Path;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import javax.sql.DataSource;
import org.sqlite.SQLiteDataSource;

/**
 * A file-backed SQLite database in a temporary directory, with unique table names per test so WAL
 * mode, foreign keys and concurrent connections behave as in production.
 */
final class SqliteTestDb {
    final DataSource dataSource;
    private final List<String> tables = new ArrayList<>();

    SqliteTestDb(Path dir) {
        SQLiteDataSource ds = new SQLiteDataSource();
        Path dbFile = dir.resolve("earful-" + UUID.randomUUID() + ".db");
        ds.setUrl("jdbc:sqlite:" + dbFile.toAbsolutePath());
        this.dataSource = ds;
    }

    /** A table name no other test uses. */
    String uniqueTable(String prefix) {
        String table = prefix + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        tables.add(table);
        return table;
    }

    /** A feedback store in a fresh table, its schema made. */
    SqliteFeedbackStore freshStore(String prefix) {
        SqliteFeedbackStore store = new SqliteFeedbackStore(dataSource, uniqueTable(prefix));
        store.ensureSchema();
        return store;
    }

    /** A file store in a fresh table, its schema made. */
    SqliteFileStore freshFileStore(String prefix) {
        SqliteFileStore store = new SqliteFileStore(dataSource, uniqueTable(prefix));
        store.ensureSchema();
        return store;
    }

    /** The last table {@link #uniqueTable} named. */
    String lastTable() {
        return tables.get(tables.size() - 1);
    }

    void sql(String statement) throws SQLException {
        try (Connection c = SqliteSupport.openConnection(dataSource);
                Statement s = c.createStatement()) {
            s.execute(statement);
        }
    }

    long scalar(String query) throws SQLException {
        try (Connection c = SqliteSupport.openConnection(dataSource);
                Statement s = c.createStatement();
                ResultSet r = s.executeQuery(query)) {
            r.next();
            return r.getLong(1);
        }
    }

    String text(String query) throws SQLException {
        try (Connection c = SqliteSupport.openConnection(dataSource);
                Statement s = c.createStatement();
                ResultSet r = s.executeQuery(query)) {
            r.next();
            return r.getString(1);
        }
    }
}
