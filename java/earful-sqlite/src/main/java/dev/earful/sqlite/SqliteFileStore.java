package dev.earful.sqlite;

import dev.earful.AcceptedFile;
import dev.earful.FileStore;
import dev.earful.StoredFile;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import javax.sql.DataSource;

/**
 * Screenshots and recordings in a SQLite table, the same table {@code @earful-dev/sqlite} and
 * {@code Earful.Sqlite} use (their {@code schemaSql}), keyed by {@code {reportId}/{n}.{ext}}. Run
 * {@link #ensureSchema()} once, or put {@link #schemaSql()} in your own migrations.
 */
public final class SqliteFileStore implements FileStore {
    private final DataSource dataSource;
    private final String table;

    /** A store in the table {@code feedback_files}. */
    public SqliteFileStore(DataSource dataSource) {
        this(dataSource, "feedback_files");
    }

    /**
     * A store in {@code table}.
     *
     * @throws IllegalArgumentException for a name that is not a plain SQLite identifier
     */
    public SqliteFileStore(DataSource dataSource, String table) {
        this.dataSource = dataSource;
        this.table = SqliteSupport.validateTable(table);
    }

    /** The DDL for the files table and its report index. Idempotent. */
    public String schemaSql() {
        return String.join(";\n", schemaStatements()) + ";";
    }

    private List<String> schemaStatements() {
        return List.of(
                "CREATE TABLE IF NOT EXISTS "
                        + table
                        + " (\n"
                        + "  key TEXT PRIMARY KEY,\n"
                        + "  report_id TEXT NOT NULL,\n"
                        + "  content_type TEXT NOT NULL,\n"
                        + "  size INTEGER NOT NULL,\n"
                        + "  bytes BLOB NOT NULL,\n"
                        + "  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))\n"
                        + ")",
                "CREATE INDEX IF NOT EXISTS "
                        + table
                        + "_report_id_idx ON "
                        + table
                        + " (report_id)");
    }

    /** Turns on WAL mode and runs {@link #schemaSql()}. */
    public void ensureSchema() {
        try (Connection c = SqliteSupport.openConnection(dataSource);
                Statement s = c.createStatement()) {
            s.execute("PRAGMA journal_mode = WAL");
            for (String stmt : schemaStatements()) {
                s.execute(stmt);
            }
        } catch (SQLException e) {
            throw new IllegalStateException("ensureSchema failed", e);
        }
    }

    @Override
    public List<StoredFile> save(UUID reportId, List<AcceptedFile> files) {
        if (files.isEmpty()) {
            return List.of();
        }
        String now = SqliteSupport.formatInstant(Instant.now());
        try {
            return SqliteSupport.inImmediateTx(
                    dataSource, c -> insertFiles(c, reportId, files, now));
        } catch (SQLException e) {
            throw new IllegalStateException("save failed for report " + reportId, e);
        }
    }

    private List<StoredFile> insertFiles(
            Connection c, UUID reportId, List<AcceptedFile> files, String now) throws SQLException {
        String sql =
                "INSERT INTO "
                        + table
                        + " (key, report_id, content_type, size, bytes, created_at)"
                        + " VALUES (?, ?, ?, ?, ?, ?)";
        String reportIdText = reportId.toString();
        List<StoredFile> stored = new ArrayList<>(files.size());
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            for (int i = 0; i < files.size(); i++) {
                AcceptedFile file = files.get(i);
                String key = reportIdText + "/" + (i + 1) + "." + file.extension();
                byte[] bytes = file.bytes();
                ps.setString(1, key);
                ps.setString(2, reportIdText);
                ps.setString(3, file.contentType());
                ps.setLong(4, bytes.length);
                ps.setBytes(5, bytes);
                ps.setString(6, now);
                ps.executeUpdate();
                stored.add(new StoredFile(key, file.contentType(), bytes.length));
            }
        }
        return List.copyOf(stored);
    }

    /** The file's bytes, or empty when there is no such key. */
    @Override
    public Optional<byte[]> read(String key) {
        String sql = "SELECT bytes FROM " + table + " WHERE key = ?";
        try (Connection c = SqliteSupport.openConnection(dataSource);
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, key);
            try (ResultSet rs = ps.executeQuery()) {
                if (!rs.next()) {
                    return Optional.empty();
                }
                byte[] bytes = rs.getBytes(1);
                return Optional.of(bytes != null ? bytes : new byte[0]);
            }
        } catch (SQLException e) {
            throw new IllegalStateException("read failed for key " + key, e);
        }
    }

    /** Deletes the keys in batches of 500; keys that do not exist are ignored. */
    @Override
    public void delete(List<String> keys) {
        if (keys.isEmpty()) {
            return;
        }
        try {
            SqliteSupport.inImmediateTxVoid(
                    dataSource, c -> SqliteSupport.deleteInBatches(c, table, "key", keys));
        } catch (SQLException e) {
            throw new IllegalStateException("delete failed", e);
        }
    }
}
