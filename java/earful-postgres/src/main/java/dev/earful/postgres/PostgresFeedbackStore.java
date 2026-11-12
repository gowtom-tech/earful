package dev.earful.postgres;

import dev.earful.AnonymizeResult;
import dev.earful.FeedbackReport;
import dev.earful.ReportRef;
import dev.earful.StatusChangeDetails;
import dev.earful.StoredFile;
import dev.earful.TriageStore;
import java.io.StringReader;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * Reports in a PostgreSQL table, the same table @earful/postgres and Earful.PostgreSql use (their
 * {@code schemaSql}): ids as uuid, files as jsonb array of {@code {key, contentType, size}}, times
 * as timestamptz. Run {@link #ensureSchema()} once, or put {@link #schemaSql()} in your own
 * migrations (Flyway, Liquibase).
 */
public final class PostgresFeedbackStore implements TriageStore {
    /** A table name, optionally schema-qualified: letters, digits and underscores only. */
    private static final Pattern TABLE =
            Pattern.compile("[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)?");

    private final DataSource dataSource;
    private final String table;
    private final String indexName;
    private final String outbox;

    /** A store in the table {@code feedback_reports}. */
    public PostgresFeedbackStore(DataSource dataSource) {
        this(dataSource, "feedback_reports");
    }

    /**
     * A store in {@code table}, which may name a schema ({@code feedback.reports}).
     *
     * @throws IllegalArgumentException for a name that is not a plain, optionally qualified
     *     identifier
     */
    public PostgresFeedbackStore(DataSource dataSource, String table) {
        if (!TABLE.matcher(table).matches()) {
            throw new IllegalArgumentException("Not a plain table name: " + table);
        }
        this.dataSource = dataSource;
        this.table = table;
        this.indexName = table.replace('.', '_') + "_status_created_idx";
        this.outbox = table + "_outbox";
    }

    /**
     * The DDL for the reports table and its outbox, the same as the other implementations'.
     * Idempotent.
     */
    public String schemaSql() {
        String due = outbox.replace('.', '_') + "_due_idx";
        return "CREATE TABLE IF NOT EXISTS "
                + table
                + " (\n"
                + "  id uuid PRIMARY KEY,\n"
                + "  category text NOT NULL,\n"
                + "  message text NOT NULL,\n"
                + "  contact_email text,\n"
                + "  page text,\n"
                + "  reporter_id text,\n"
                + "  user_agent text,\n"
                + "  files jsonb NOT NULL DEFAULT '[]'::jsonb,\n"
                + "  status text NOT NULL DEFAULT 'new',\n"
                + "  created_at timestamptz NOT NULL DEFAULT now(),\n"
                + "  resolved_at timestamptz,\n"
                + "  resolution text\n"
                + ");\n"
                + "CREATE INDEX IF NOT EXISTS "
                + indexName
                + " ON "
                + table
                + " (status, created_at DESC);\n"
                + "ALTER TABLE "
                + table
                + " ADD COLUMN IF NOT EXISTS status_change_count integer NOT NULL DEFAULT 0;\n"
                + "CREATE TABLE IF NOT EXISTS "
                + outbox
                + " (\n"
                + "  event_id text NOT NULL,\n"
                + "  publisher text NOT NULL,\n"
                + "  report_id uuid NOT NULL REFERENCES "
                + table
                + " (id) ON DELETE CASCADE,\n"
                + "  type text NOT NULL,\n"
                + "  payload text NOT NULL,\n"
                + "  state text NOT NULL DEFAULT 'pending',\n"
                + "  attempts integer NOT NULL DEFAULT 0,\n"
                + "  next_attempt_at timestamptz,\n"
                + "  locked_until timestamptz NOT NULL DEFAULT '1970-01-01T00:00:00Z',\n"
                + "  lease text,\n"
                + "  created_at timestamptz NOT NULL,\n"
                + "  delivered_at timestamptz,\n"
                + "  dead_at timestamptz,\n"
                + "  last_error text,\n"
                + "  PRIMARY KEY (event_id, publisher)\n"
                + ");\n"
                + "CREATE INDEX IF NOT EXISTS "
                + due
                + " ON "
                + outbox
                + " (publisher, next_attempt_at) WHERE state = 'pending';";
    }

    /** Runs {@link #schemaSql()}. */
    public void ensureSchema() {
        execute(schemaSql());
    }

    @Override
    public void save(FeedbackReport report) {
        String sql =
                "INSERT INTO "
                        + table
                        + " (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)"
                        + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setObject(1, report.id());
            ps.setString(2, report.category());
            ps.setString(3, report.message());
            ps.setObject(4, report.contactEmail());
            ps.setObject(5, report.page());
            ps.setObject(6, report.reporterId());
            ps.setObject(7, report.userAgent());
            ps.setObject(8, filesToJson(report.files()), java.sql.Types.OTHER);
            ps.setString(9, report.status());
            ps.setObject(10, toOffsetDateTime(report.createdAt()));
            ps.setObject(
                    11, report.resolvedAt() == null ? null : toOffsetDateTime(report.resolvedAt()));
            ps.setObject(12, report.resolution());
            ps.executeUpdate();
        } catch (SQLException e) {
            throw new IllegalStateException("save failed for report " + report.id(), e);
        }
    }

    @Override
    public List<FeedbackReport> list(@Nullable String status, int limit) {
        String sql;
        if (status != null) {
            sql = "SELECT * FROM " + table + " WHERE status = ? ORDER BY created_at DESC LIMIT ?";
        } else {
            sql = "SELECT * FROM " + table + " ORDER BY created_at DESC LIMIT ?";
        }
        List<FeedbackReport> result = new ArrayList<>();
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            if (status != null) {
                ps.setString(1, status);
            }
            ps.setInt(status != null ? 2 : 1, limit);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    result.add(toReport(rs));
                }
            }
        } catch (SQLException e) {
            throw new IllegalStateException("list failed", e);
        }
        return result;
    }

    @Override
    public Optional<FeedbackReport> find(String idOrPrefix) {
        String prefix = ReportRef.toIdPrefix(idOrPrefix);
        if (prefix == null) {
            return Optional.empty();
        }
        String sql = "SELECT * FROM " + table + " WHERE id::text LIKE ? LIMIT 2";
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, prefix + "%");
            List<FeedbackReport> matches = new ArrayList<>();
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    matches.add(toReport(rs));
                }
            }
            return matches.size() == 1 ? Optional.of(matches.get(0)) : Optional.empty();
        } catch (SQLException e) {
            throw new IllegalStateException("find failed for " + idOrPrefix, e);
        }
    }

    @Override
    public boolean setStatus(
            UUID id,
            String status,
            @Nullable String resolution,
            @Nullable StatusChangeDetails details) {
        String sql =
                "UPDATE "
                        + table
                        + " SET status = ?, resolution = ?,"
                        + " resolved_at = CASE WHEN ? IN ('new', 'in_progress') THEN NULL ELSE now() END,"
                        + " status_change_count = status_change_count + 1"
                        + " WHERE id = ?";
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, status);
            ps.setObject(2, resolution, java.sql.Types.OTHER);
            ps.setString(3, status);
            ps.setObject(4, id, java.sql.Types.OTHER);
            return ps.executeUpdate() == 1;
        } catch (SQLException e) {
            throw new IllegalStateException("setStatus failed for " + id, e);
        }
    }

    @Override
    public AnonymizeResult anonymizeReporter(String reporterId) {
        // Collect file keys from the reporter's reports, then anonymize.
        List<String> fileKeys = new ArrayList<>();
        List<UUID> ids = new ArrayList<>();

        // CTE: read files before clearing them.
        String selectSql =
                "WITH old AS (SELECT id, files FROM "
                        + table
                        + " WHERE reporter_id = ? FOR UPDATE) "
                        + "UPDATE "
                        + table
                        + " AS t "
                        + "SET reporter_id = NULL, contact_email = NULL, user_agent = NULL, files = '[]'::jsonb "
                        + "FROM old WHERE t.id = old.id "
                        + "RETURNING old.files::text, old.id";

        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(selectSql)) {
            ps.setString(1, reporterId);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String filesJson = rs.getString(1);
                    if (filesJson != null) {
                        List<StoredFile> files = parseFiles(filesJson);
                        for (StoredFile f : files) {
                            fileKeys.add(f.key());
                        }
                    }
                    ids.add(rs.getObject(2, UUID.class));
                }
            }
        } catch (SQLException e) {
            throw new IllegalStateException(
                    "anonymizeReporter failed", e); // never the user id: it ends up in logs
        }

        return new AnonymizeResult(ids.size(), fileKeys);
    }

    // -- private helpers ----------------------------------------------------------

    private static OffsetDateTime toOffsetDateTime(Instant instant) {
        return OffsetDateTime.ofInstant(instant, ZoneOffset.UTC);
    }

    private static String filesToJson(List<StoredFile> files) {
        if (files == null || files.isEmpty()) {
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
            sb.append("}");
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
    static List<StoredFile> parseFiles(String json) {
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
                StoredFile file = parseOneFile(parser);
                files.add(file);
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
        } catch (java.io.IOException e) {
            throw new IllegalStateException("parseFiles failed", e);
        }
        return files;
    }

    private static void skipWhitespace(JsonParser p) throws java.io.IOException {
        int ch;
        while ((ch = peek(p)) != -1 && Character.isWhitespace(ch)) {
            p.read();
        }
    }

    private static int peek(JsonParser p) throws java.io.IOException {
        return p.peek();
    }

    private static StoredFile parseOneFile(JsonParser p) throws java.io.IOException {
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
                // Skip unknown fields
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

    private static String readString(JsonParser p) throws java.io.IOException {
        int ch = peek(p);
        if (ch != '"') {
            throw new IllegalStateException("Expected '\"' at position " + p.pos());
        }
        p.read(); // skip opening quote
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

    private static void readEscape(JsonParser p, StringBuilder sb) throws java.io.IOException {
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

    private static void readUnicodeEscape(JsonParser p, StringBuilder sb)
            throws java.io.IOException {
        int codePoint = 0;
        for (int i = 0; i < 4; i++) {
            int hex = p.read();
            codePoint = (codePoint << 4) | hexDigit(hex);
        }
        sb.append((char) codePoint);
    }

    private static long readLong(JsonParser p) throws java.io.IOException {
        skipWhitespace(p);
        int ch;
        boolean negative = false;
        while ((ch = peek(p)) != -1 && Character.isWhitespace(ch)) {
            p.read();
        }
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

    private static void skipValue(JsonParser p) throws java.io.IOException {
        int ch = peek(p);
        if (ch == '"') {
            readString(p);
        } else if (ch == '{') {
            skipObject(p);
        } else if (ch == '[') {
            skipArray(p);
        } else {
            // Skip number, true, false, null
            while ((ch = peek(p)) != -1 && ch != ',' && ch != '}' && ch != ']') {
                p.read();
            }
        }
    }

    private static void skipObject(JsonParser p) throws java.io.IOException {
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

    private static void skipArray(JsonParser p) throws java.io.IOException {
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
        if (ch >= '0' && ch <= '9') return ch - '0';
        if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
        if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
        return 0;
    }

    /** Tiny JSON text parser for the file arrays. */
    static final class JsonParser {
        private final java.io.Reader reader;
        private int nextChar = -1;
        private int pos = 0;

        JsonParser(java.io.Reader reader) {
            this.reader = reader;
        }

        int peek() throws java.io.IOException {
            if (nextChar == -1) {
                nextChar = reader.read();
            }
            return nextChar;
        }

        int read() throws java.io.IOException {
            if (nextChar == -1) {
                return reader.read();
            }
            int ch = nextChar;
            nextChar = -1;
            pos++;
            return ch;
        }

        void expect(char expected) throws java.io.IOException {
            int ch = read();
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

    /** Execute a statement with no parameters (schema, etc.). */
    private void execute(String sql) {
        try (Connection c = dataSource.getConnection();
                Statement s = c.createStatement()) {
            s.execute(sql);
        } catch (SQLException e) {
            throw new IllegalStateException(
                    "execute failed: " + sql.substring(0, Math.min(80, sql.length())), e);
        }
    }

    /** Convert a result set row to a FeedbackReport. */
    private static FeedbackReport toReport(ResultSet rs) throws SQLException {
        UUID id = rs.getObject("id", UUID.class);
        String category = rs.getString("category");
        String message = rs.getString("message");
        String contactEmail = rs.getString("contact_email");
        String page = rs.getString("page");
        String reporterId = rs.getString("reporter_id");
        String userAgent = rs.getString("user_agent");
        String filesText = rs.getString("files");
        List<StoredFile> files =
                filesText != null ? parseFiles(filesText) : Collections.emptyList();
        String status = rs.getString("status");
        OffsetDateTime createdAt = rs.getObject("created_at", OffsetDateTime.class);
        OffsetDateTime resolvedAt = rs.getObject("resolved_at", OffsetDateTime.class);
        String resolution = rs.getString("resolution");

        return new FeedbackReport(
                id,
                category,
                message,
                contactEmail,
                page,
                reporterId,
                userAgent,
                files,
                status,
                createdAt != null ? createdAt.toInstant() : Instant.now(),
                resolvedAt != null ? resolvedAt.toInstant() : null,
                resolution);
    }
}
