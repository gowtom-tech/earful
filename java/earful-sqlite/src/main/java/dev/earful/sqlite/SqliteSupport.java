package dev.earful.sqlite;

import dev.earful.StoredFile;
import java.io.IOException;
import java.io.Reader;
import java.io.StringReader;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/** Shared SQLite connection, transaction, timestamp and JSON helpers for this package. */
final class SqliteSupport {
    static final String EPOCH = "1970-01-01T00:00:00.000Z";
    static final int DELETE_BATCH = 500;

    /** Plain SQLite table identifier: letters, digits and underscores only. */
    private static final Pattern TABLE = Pattern.compile("[A-Za-z_][A-Za-z0-9_]*");

    /** Fixed-width UTC ISO-8601 with milliseconds, so text ordering matches time ordering. */
    private static final DateTimeFormatter ISO_MILLIS =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC);

    private SqliteSupport() {}

    /** Work run inside an explicit {@code BEGIN IMMEDIATE ... COMMIT} transaction. */
    @FunctionalInterface
    interface SqlWork<T> {
        T run(Connection connection) throws SQLException;
    }

    /** Void work run inside an explicit {@code BEGIN IMMEDIATE ... COMMIT} transaction. */
    @FunctionalInterface
    interface SqlAction {
        void run(Connection connection) throws SQLException;
    }

    static String validateTable(String name) {
        if (!TABLE.matcher(name).matches()) {
            throw new IllegalArgumentException("Not a plain table name: " + name);
        }
        return name;
    }

    static String formatInstant(Instant instant) {
        return ISO_MILLIS.format(instant);
    }

    static Instant parseInstant(String text) {
        return Instant.parse(text);
    }

    /**
     * Opens a connection with foreign keys and busy waiting turned on. Leaves {@code autoCommit}
     * true so callers start write transactions explicitly with {@code BEGIN IMMEDIATE}.
     */
    static Connection openConnection(DataSource dataSource) throws SQLException {
        Connection c = dataSource.getConnection();
        try (Statement s = c.createStatement()) {
            s.execute("PRAGMA foreign_keys = ON");
            s.execute("PRAGMA busy_timeout = 5000");
            return c;
        } catch (SQLException e) {
            try {
                c.close();
            } catch (SQLException suppressed) {
                e.addSuppressed(suppressed);
            }
            throw e;
        }
    }

    static void exec(Connection c, String sql) throws SQLException {
        try (Statement s = c.createStatement()) {
            s.execute(sql);
        }
    }

    /**
     * Runs {@code work} inside {@code BEGIN IMMEDIATE ... COMMIT} without calling {@code
     * setAutoCommit(false)}, which would start a DEFERRED transaction that deadlocks under
     * concurrent writers.
     */
    static <T> T inImmediateTx(DataSource dataSource, SqlWork<T> work) throws SQLException {
        try (Connection c = openConnection(dataSource)) {
            exec(c, "BEGIN IMMEDIATE");
            try {
                T result = work.run(c);
                exec(c, "COMMIT");
                return result;
            } catch (SQLException | RuntimeException e) {
                rollbackQuietly(c, e);
                throw e;
            }
        }
    }

    static void inImmediateTxVoid(DataSource dataSource, SqlAction action) throws SQLException {
        inImmediateTx(
                dataSource,
                c -> {
                    action.run(c);
                    return Boolean.TRUE;
                });
    }

    private static void rollbackQuietly(Connection c, Exception original) {
        try {
            exec(c, "ROLLBACK");
        } catch (SQLException suppressed) {
            original.addSuppressed(suppressed);
        }
    }

    static boolean tableExists(Connection c, String tableName) throws SQLException {
        String sql = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?";
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, tableName);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next();
            }
        }
    }

    static boolean columnExists(Connection c, String tableName, String columnName)
            throws SQLException {
        String sql = "PRAGMA table_info(" + tableName + ")";
        try (Statement s = c.createStatement();
                ResultSet rs = s.executeQuery(sql)) {
            while (rs.next()) {
                if (columnName.equals(rs.getString("name"))) {
                    return true;
                }
            }
            return false;
        }
    }

    static void deleteInBatches(Connection c, String table, String column, List<String> values)
            throws SQLException {
        for (int start = 0; start < values.size(); start += DELETE_BATCH) {
            List<String> batch =
                    values.subList(start, Math.min(values.size(), start + DELETE_BATCH));
            String sql =
                    "DELETE FROM "
                            + table
                            + " WHERE "
                            + column
                            + " IN ("
                            + placeholders(batch.size())
                            + ")";
            try (PreparedStatement ps = c.prepareStatement(sql)) {
                for (int i = 0; i < batch.size(); i++) {
                    ps.setString(i + 1, batch.get(i));
                }
                ps.executeUpdate();
            }
        }
    }

    static String placeholders(int count) {
        return String.join(",", Collections.nCopies(count, "?"));
    }

    static String filesToJson(List<StoredFile> files) {
        if (files.isEmpty()) {
            return "[]";
        }
        StringBuilder sb = new StringBuilder("[");
        for (int i = 0; i < files.size(); i++) {
            StoredFile f = files.get(i);
            if (i > 0) {
                sb.append(',');
            }
            sb.append("{\"key\":\"");
            escapeJson(sb, f.key());
            sb.append("\",\"contentType\":\"");
            escapeJson(sb, f.contentType());
            sb.append("\",\"size\":");
            sb.append(f.size());
            sb.append('}');
        }
        sb.append(']');
        return sb.toString();
    }

    private static void escapeJson(StringBuilder sb, String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            sb.append(
                    switch (c) {
                        case '"' -> "\\\"";
                        case '\\' -> "\\\\";
                        case '\n' -> "\\n";
                        case '\r' -> "\\r";
                        case '\t' -> "\\t";
                        default -> String.valueOf(c);
                    });
        }
    }

    /** Minimal JSON parser for the shape [{"key":"...","contentType":"...","size":123}]. */
    static List<StoredFile> parseFiles(@Nullable String json) {
        if (json == null || json.isEmpty() || "[]".equals(json.trim())) {
            return new ArrayList<>();
        }
        List<StoredFile> files = new ArrayList<>();
        try (StringReader reader = new StringReader(json)) {
            JsonParser parser = new JsonParser(reader);
            parser.expect('[');
            skipWhitespace(parser);
            if (peek(parser) == ']') {
                parser.read();
                return files;
            }
            while (true) {
                files.add(parseOneFile(parser));
                skipWhitespace(parser);
                int next = peek(parser);
                if (next == ']') {
                    parser.read();
                    break;
                }
                if (next != ',') {
                    throw new IllegalStateException(
                            "Expected ',' or ']' in file array at position " + parser.pos());
                }
                parser.read();
            }
        } catch (IOException e) {
            throw new IllegalStateException("parseFiles failed", e);
        }
        return files;
    }

    private static void skipWhitespace(JsonParser p) throws IOException {
        int ch;
        while ((ch = peek(p)) != -1 && Character.isWhitespace(ch)) {
            p.read();
        }
    }

    private static int peek(JsonParser p) throws IOException {
        return p.peek();
    }

    private static StoredFile parseOneFile(JsonParser p) throws IOException {
        p.expect('{');
        String key = null;
        String contentType = null;
        long size = 0;
        while (true) {
            skipWhitespace(p);
            String fieldName = readString(p);
            skipWhitespace(p);
            p.expect(':');
            skipWhitespace(p);
            if ("key".equals(fieldName)) {
                key = readString(p);
            } else if ("contentType".equals(fieldName)) {
                contentType = readString(p);
            } else if ("size".equals(fieldName)) {
                size = readLong(p);
            } else {
                skipValue(p);
            }
            skipWhitespace(p);
            int next = peek(p);
            if (next == '}') {
                p.read();
                break;
            }
            if (next != ',') {
                throw new IllegalStateException(
                        "Expected ',' or '}' in file object at position " + p.pos());
            }
            p.read();
        }
        return new StoredFile(key != null ? key : "", contentType != null ? contentType : "", size);
    }

    private static String readString(JsonParser p) throws IOException {
        skipWhitespace(p);
        int ch = peek(p);
        if (ch != '"') {
            throw new IllegalStateException("Expected '\"' at position " + p.pos());
        }
        p.read();
        StringBuilder sb = new StringBuilder();
        while (true) {
            ch = p.read();
            if (ch == -1) {
                throw new IllegalStateException("Unexpected end of string at position " + p.pos());
            }
            if (ch == '"') {
                break;
            }
            if (ch == '\\') {
                readEscape(p, sb);
            } else {
                sb.append((char) ch);
            }
        }
        return sb.toString();
    }

    private static void readEscape(JsonParser p, StringBuilder sb) throws IOException {
        int ch = p.read();
        switch (ch) {
            case '"' -> sb.append('"');
            case '\\' -> sb.append('\\');
            case 'n' -> sb.append('\n');
            case 'r' -> sb.append('\r');
            case 't' -> sb.append('\t');
            case '/' -> sb.append('/');
            case 'u' -> readUnicodeEscape(p, sb);
            default -> sb.append((char) ch);
        }
    }

    private static void readUnicodeEscape(JsonParser p, StringBuilder sb) throws IOException {
        int codePoint = 0;
        for (int i = 0; i < 4; i++) {
            int hex = p.read();
            codePoint = (codePoint << 4) | hexDigit(hex);
        }
        sb.append((char) codePoint);
    }

    private static long readLong(JsonParser p) throws IOException {
        skipWhitespace(p);
        int ch = peek(p);
        boolean negative = false;
        if (ch == '-') {
            negative = true;
            p.read();
        }
        long result = 0;
        while (true) {
            ch = peek(p);
            if (ch < '0' || ch > '9') {
                break;
            }
            p.read();
            result = result * 10 + (ch - '0');
        }
        return negative ? -result : result;
    }

    private static void skipValue(JsonParser p) throws IOException {
        skipWhitespace(p);
        int ch = peek(p);
        if (ch == '"') {
            readString(p);
        } else if (ch == '{') {
            skipObject(p);
        } else if (ch == '[') {
            skipArray(p);
        } else {
            while ((ch = peek(p)) != -1 && ch != ',' && ch != '}' && ch != ']') {
                p.read();
            }
        }
    }

    private static void skipObject(JsonParser p) throws IOException {
        p.expect('{');
        skipWhitespace(p);
        if (peek(p) == '}') {
            p.read();
            return;
        }
        while (true) {
            readString(p);
            skipWhitespace(p);
            p.expect(':');
            skipValue(p);
            skipWhitespace(p);
            if (peek(p) == '}') {
                p.read();
                break;
            }
            p.expect(',');
        }
    }

    private static void skipArray(JsonParser p) throws IOException {
        p.expect('[');
        skipWhitespace(p);
        if (peek(p) == ']') {
            p.read();
            return;
        }
        while (true) {
            skipValue(p);
            skipWhitespace(p);
            if (peek(p) == ']') {
                p.read();
                break;
            }
            p.expect(',');
        }
    }

    private static int hexDigit(int ch) {
        if (ch >= '0' && ch <= '9') {
            return ch - '0';
        }
        if (ch >= 'a' && ch <= 'f') {
            return ch - 'a' + 10;
        }
        if (ch >= 'A' && ch <= 'F') {
            return ch - 'A' + 10;
        }
        return 0;
    }

    /** Tiny JSON text parser for the file arrays. */
    private static final class JsonParser {
        private final Reader reader;
        private int nextChar = -1;
        private int pos;

        JsonParser(Reader reader) {
            this.reader = reader;
        }

        int peek() throws IOException {
            if (nextChar == -1) {
                nextChar = reader.read();
            }
            return nextChar;
        }

        int read() throws IOException {
            if (nextChar == -1) {
                pos++;
                return reader.read();
            }
            int ch = nextChar;
            nextChar = -1;
            pos++;
            return ch;
        }

        void expect(char expected) throws IOException {
            int ch = read();
            while (ch != -1 && Character.isWhitespace(ch)) {
                ch = read();
            }
            if (ch != expected) {
                throw new IllegalStateException(
                        "Expected '"
                                + expected
                                + "' but got '"
                                + (char) ch
                                + "' at position "
                                + pos);
            }
        }

        int pos() {
            return pos;
        }
    }
}
