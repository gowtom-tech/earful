package dev.earful.postgres;

import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import javax.sql.DataSource;
import org.postgresql.ds.PGSimpleDataSource;

/**
 * The PostgreSQL of ../docker-compose.test.yml (port 54329, or EARFUL_POSTGRES_JDBC), with tables
 * of unique names that {@link #dropAll()} removes. Tests fail, never skip, when it is not running.
 */
final class PostgresTestDb {
    final DataSource dataSource = dataSource();
    private final List<String> tables = new ArrayList<>();

    private static DataSource dataSource() {
        PGSimpleDataSource ds = new PGSimpleDataSource();
        String url = System.getenv("EARFUL_POSTGRES_JDBC");
        ds.setUrl(url != null ? url : "jdbc:postgresql://127.0.0.1:54329/feedback");
        ds.setUser("postgres");
        ds.setPassword("feedback");
        return ds;
    }

    /** A table name no other test uses, dropped (with its outbox) by {@link #dropAll()}. */
    String uniqueTable(String prefix) {
        String table = prefix + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        tables.add(table);
        return table;
    }

    /** A store in a fresh table, its schema made. */
    PostgresFeedbackStore freshStore(String prefix) {
        PostgresFeedbackStore store = new PostgresFeedbackStore(dataSource, uniqueTable(prefix));
        store.ensureSchema();
        return store;
    }

    /** The last table {@link #uniqueTable} named. */
    String lastTable() {
        return tables.get(tables.size() - 1);
    }

    void sql(String statement) throws SQLException {
        try (Connection c = dataSource.getConnection();
                Statement s = c.createStatement()) {
            s.execute(statement);
        }
    }

    long scalar(String query) throws SQLException {
        try (Connection c = dataSource.getConnection();
                Statement s = c.createStatement();
                ResultSet r = s.executeQuery(query)) {
            r.next();
            return r.getLong(1);
        }
    }

    String text(String query) throws SQLException {
        try (Connection c = dataSource.getConnection();
                Statement s = c.createStatement();
                ResultSet r = s.executeQuery(query)) {
            r.next();
            return r.getString(1);
        }
    }

    void dropAll() throws SQLException {
        for (String t : tables) {
            sql("DROP TABLE IF EXISTS " + t + "_outbox, " + t);
        }
        tables.clear();
    }
}
