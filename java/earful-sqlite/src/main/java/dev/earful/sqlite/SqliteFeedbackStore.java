package dev.earful.sqlite;

import dev.earful.AnonymizeResult;
import dev.earful.ClaimedDelivery;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.OutboxEntry;
import dev.earful.OutboxStats;
import dev.earful.OutboxStore;
import dev.earful.RedriveFilter;
import dev.earful.ReportEvents;
import dev.earful.ReportRef;
import dev.earful.StatusChange;
import dev.earful.StatusChangeDetails;
import dev.earful.StoredFile;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * Reports in a SQLite table, the same table {@code @earful-dev/sqlite} and {@code Earful.Sqlite}
 * use (their {@code schemaSql}): ids as text, files as a JSON array of {@code {key, contentType,
 * size}}, times as fixed-width UTC ISO-8601 strings with milliseconds. Run {@link #ensureSchema()}
 * once, or put {@link #schemaSql()} in your own migrations.
 *
 * <p>It is also an event outbox (docs/events.md), in the same {@code feedback_outbox} table as the
 * other implementations: multi-statement writes run inside explicit {@code BEGIN IMMEDIATE ...
 * COMMIT} transactions, so concurrent threads wait on {@code busy_timeout} instead of deadlocking
 * on deferred lock upgrades.
 */
public final class SqliteFeedbackStore implements OutboxStore {
    private final DataSource dataSource;
    private final String table;
    private final String indexName;
    private final String outbox;
    private final @Nullable String filesTable;

    /** A store in the table {@code feedback_reports} with outbox {@code feedback_outbox}. */
    public SqliteFeedbackStore(DataSource dataSource) {
        this(dataSource, "feedback_reports");
    }

    /**
     * A store in {@code table}. Its outbox is {@code feedback_outbox} next to the default {@code
     * feedback_reports}, and {@code <table>_outbox} next to any other table, as in the other
     * implementations.
     *
     * @throws IllegalArgumentException for a name that is not a plain SQLite identifier
     */
    public SqliteFeedbackStore(DataSource dataSource, String table) {
        this(
                dataSource,
                table,
                "feedback_reports".equals(table) ? "feedback_outbox" : table + "_outbox");
    }

    /**
     * A store in {@code table} with its event outbox in {@code outboxTable}.
     *
     * @throws IllegalArgumentException for a name that is not a plain SQLite identifier
     */
    public SqliteFeedbackStore(DataSource dataSource, String table, String outboxTable) {
        this(dataSource, table, outboxTable, null);
    }

    /**
     * A store in {@code table} with its event outbox in {@code outboxTable} and an optional {@code
     * filesTable} (managed by {@link SqliteFileStore}) whose rows are deleted in the same
     * transaction when {@link #anonymizeReporter} runs.
     *
     * @throws IllegalArgumentException for a name that is not a plain SQLite identifier
     */
    public SqliteFeedbackStore(
            DataSource dataSource, String table, String outboxTable, @Nullable String filesTable) {
        this.dataSource = dataSource;
        this.table = SqliteSupport.validateTable(table);
        this.indexName = this.table + "_status_created_idx";
        this.outbox = SqliteSupport.validateTable(outboxTable);
        this.filesTable = filesTable == null ? null : SqliteSupport.validateTable(filesTable);
    }

    /**
     * The DDL for the reports table and its outbox, identical to the TypeScript and .NET SQLite
     * implementations. Idempotent.
     */
    public String schemaSql() {
        return String.join(";\n", schemaStatements()) + ";";
    }

    private List<String> schemaStatements() {
        String due = outbox + "_due_idx";
        return List.of(
                "CREATE TABLE IF NOT EXISTS "
                        + table
                        + " (\n"
                        + "  id TEXT PRIMARY KEY,\n"
                        + "  category TEXT NOT NULL,\n"
                        + "  message TEXT NOT NULL,\n"
                        + "  contact_email TEXT,\n"
                        + "  page TEXT,\n"
                        + "  reporter_id TEXT,\n"
                        + "  user_agent TEXT,\n"
                        + "  files TEXT NOT NULL DEFAULT '[]',\n"
                        + "  status TEXT NOT NULL DEFAULT 'new',\n"
                        + "  status_change_count INTEGER NOT NULL DEFAULT 0,\n"
                        + "  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),\n"
                        + "  resolved_at TEXT,\n"
                        + "  resolution TEXT\n"
                        + ")",
                "CREATE INDEX IF NOT EXISTS "
                        + indexName
                        + " ON "
                        + table
                        + " (status, created_at DESC)",
                "CREATE TABLE IF NOT EXISTS "
                        + outbox
                        + " (\n"
                        + "  event_id TEXT NOT NULL,\n"
                        + "  publisher TEXT NOT NULL,\n"
                        + "  report_id TEXT NOT NULL REFERENCES "
                        + table
                        + " (id) ON DELETE CASCADE,\n"
                        + "  type TEXT NOT NULL,\n"
                        + "  payload TEXT NOT NULL,\n"
                        + "  state TEXT NOT NULL DEFAULT 'pending',\n"
                        + "  attempts INTEGER NOT NULL DEFAULT 0,\n"
                        + "  next_attempt_at TEXT,\n"
                        + "  locked_until TEXT NOT NULL DEFAULT '"
                        + SqliteSupport.EPOCH
                        + "',\n"
                        + "  lease TEXT,\n"
                        + "  created_at TEXT NOT NULL,\n"
                        + "  delivered_at TEXT,\n"
                        + "  dead_at TEXT,\n"
                        + "  last_error TEXT,\n"
                        + "  PRIMARY KEY (event_id, publisher)\n"
                        + ")",
                "CREATE INDEX IF NOT EXISTS "
                        + due
                        + " ON "
                        + outbox
                        + " (publisher, next_attempt_at) WHERE state = 'pending'");
    }

    /** Turns on WAL mode, runs {@link #schemaSql()}, and upgrades older tables if needed. */
    public void ensureSchema() {
        try (Connection c = SqliteSupport.openConnection(dataSource);
                Statement s = c.createStatement()) {
            s.execute("PRAGMA journal_mode = WAL");
            for (String stmt : schemaStatements()) {
                s.execute(stmt);
            }
            if (!SqliteSupport.columnExists(c, table, "status_change_count")) {
                s.execute(
                        "ALTER TABLE "
                                + table
                                + " ADD COLUMN status_change_count INTEGER NOT NULL DEFAULT 0");
            }
        } catch (SQLException e) {
            throw new IllegalStateException("ensureSchema failed", e);
        }
    }

    private String insertReportSql() {
        return "INSERT INTO "
                + table
                + " (id, category, message, contact_email, page, reporter_id, user_agent, files,"
                + " status, created_at, resolved_at, resolution)"
                + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    }

    @Override
    public void save(FeedbackReport report) {
        saveWithEvents(report, List.of());
    }

    /** Writes the report and its deliveries in one immediate transaction, or neither. */
    @Override
    public void saveWithEvents(FeedbackReport report, List<OutboxEntry> entries) {
        try {
            if (entries.isEmpty()) {
                try (Connection c = SqliteSupport.openConnection(dataSource)) {
                    insertReport(c, report);
                }
                return;
            }
            SqliteSupport.inImmediateTxVoid(
                    dataSource,
                    c -> {
                        insertReport(c, report);
                        insertEntries(c, report.id(), entries);
                    });
        } catch (SQLException e) {
            throw new IllegalStateException("save failed for report " + report.id(), e);
        }
    }

    private void insertReport(Connection c, FeedbackReport report) throws SQLException {
        try (PreparedStatement ps = c.prepareStatement(insertReportSql())) {
            ps.setString(1, report.id().toString());
            ps.setString(2, report.category());
            ps.setString(3, report.message());
            ps.setString(4, report.contactEmail());
            ps.setString(5, report.page());
            ps.setString(6, report.reporterId());
            ps.setString(7, report.userAgent());
            ps.setString(8, SqliteSupport.filesToJson(report.files()));
            ps.setString(9, report.status());
            ps.setString(10, SqliteSupport.formatInstant(report.createdAt()));
            ps.setString(
                    11,
                    report.resolvedAt() == null
                            ? null
                            : SqliteSupport.formatInstant(report.resolvedAt()));
            ps.setString(12, report.resolution());
            ps.executeUpdate();
        }
    }

    private void insertEntries(Connection c, UUID reportId, List<OutboxEntry> entries)
            throws SQLException {
        String sql =
                "INSERT INTO "
                        + outbox
                        + " (event_id, publisher, report_id, type, payload, next_attempt_at,"
                        + " created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
        String reportIdText = reportId.toString();
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            for (OutboxEntry entry : entries) {
                String createdAt = SqliteSupport.formatInstant(entry.createdAt());
                ps.setString(1, entry.eventId());
                ps.setString(2, entry.publisher());
                ps.setString(3, reportIdText);
                ps.setString(4, entry.type());
                ps.setString(5, entry.payload());
                ps.setString(6, createdAt);
                ps.setString(7, createdAt);
                ps.executeUpdate();
            }
        }
    }

    @Override
    public List<FeedbackReport> list(@Nullable String status, int limit) {
        String sql =
                status != null
                        ? "SELECT * FROM "
                                + table
                                + " WHERE status = ? ORDER BY created_at DESC LIMIT ?"
                        : "SELECT * FROM " + table + " ORDER BY created_at DESC LIMIT ?";
        List<FeedbackReport> result = new ArrayList<>();
        try (Connection c = SqliteSupport.openConnection(dataSource);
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
        String sql = "SELECT * FROM " + table + " WHERE id LIKE ? LIMIT 2";
        try (Connection c = SqliteSupport.openConnection(dataSource);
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

    /**
     * Records a decision without an event. It needs neither the change count nor the outbox, so it
     * works on a table the events migration has not reached.
     *
     * @throws IllegalArgumentException for a status this version does not know
     */
    @Override
    public boolean setStatus(
            UUID id,
            String status,
            @Nullable String resolution,
            @Nullable StatusChangeDetails details) {
        requireKnown(status);
        String resolvedAt =
                FeedbackStatus.isOpen(status) ? null : SqliteSupport.formatInstant(Instant.now());
        String sql =
                "UPDATE " + table + " SET status = ?, resolution = ?, resolved_at = ? WHERE id = ?";
        try (Connection c = SqliteSupport.openConnection(dataSource);
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, status);
            ps.setString(2, resolution);
            ps.setString(3, resolvedAt);
            ps.setString(4, id.toString());
            return ps.executeUpdate() == 1;
        } catch (SQLException e) {
            throw new IllegalStateException("setStatus failed for " + id, e);
        }
    }

    private static void requireKnown(String status) {
        if (!FeedbackStatus.isValid(status)) {
            throw new IllegalArgumentException(
                    "Not a status: "
                            + status
                            + " (new | in_progress | addressed | declined | dismissed)");
        }
    }

    private record Current(String status, int count) {}

    /**
     * Reads the current status and change count and writes the update and deliveries inside one
     * {@code BEGIN IMMEDIATE} transaction, so concurrent status changes serialize with exact
     * sequence numbers.
     *
     * @throws IllegalArgumentException for a status this version does not know
     */
    @Override
    public boolean setStatusWithEvents(
            UUID id,
            String status,
            @Nullable String resolution,
            Function<StatusChange, List<OutboxEntry>> entries) {
        requireKnown(status);
        try {
            return SqliteSupport.inImmediateTx(
                    dataSource, c -> applyStatusChange(c, id, status, resolution, entries));
        } catch (SQLException e) {
            throw new IllegalStateException("setStatus failed for " + id, e);
        }
    }

    private boolean applyStatusChange(
            Connection c,
            UUID id,
            String status,
            @Nullable String resolution,
            Function<StatusChange, List<OutboxEntry>> entries)
            throws SQLException {
        Current current = readCurrent(c, id);
        if (current == null) {
            return false;
        }
        Instant changedAt = Instant.now().truncatedTo(ChronoUnit.MILLIS);
        List<OutboxEntry> written =
                entries.apply(
                        new StatusChange(
                                id,
                                current.status(),
                                status,
                                resolution,
                                changedAt,
                                current.count() + 1,
                                null));
        int nextCount = written.isEmpty() ? current.count() : current.count() + 1;
        updateStatusRow(c, id, status, resolution, changedAt, nextCount);
        if (!written.isEmpty()) {
            insertEntries(c, id, written);
        }
        return true;
    }

    private @Nullable Current readCurrent(Connection c, UUID id) throws SQLException {
        String sql = "SELECT status, status_change_count FROM " + table + " WHERE id = ?";
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, id.toString());
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next() ? new Current(rs.getString(1), rs.getInt(2)) : null;
            }
        }
    }

    private void updateStatusRow(
            Connection c,
            UUID id,
            String status,
            @Nullable String resolution,
            Instant changedAt,
            int nextCount)
            throws SQLException {
        String sql =
                "UPDATE "
                        + table
                        + " SET status = ?, resolution = ?, resolved_at = ?,"
                        + " status_change_count = ? WHERE id = ?";
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, status);
            ps.setString(2, resolution);
            ps.setString(
                    3,
                    FeedbackStatus.isOpen(status) ? null : SqliteSupport.formatInstant(changedAt));
            ps.setInt(4, nextCount);
            ps.setString(5, id.toString());
            ps.executeUpdate();
        }
    }

    private record PendingRow(OutboxEntry entry, int attempts) {}

    /**
     * Leases due deliveries inside {@code BEGIN IMMEDIATE}, so concurrent relays serialize without
     * handing out the same row twice.
     */
    @Override
    public List<ClaimedDelivery> claimPending(
            String publisher, int limit, Instant now, Duration lease) {
        String nowStr = SqliteSupport.formatInstant(now);
        String lockedUntilStr = SqliteSupport.formatInstant(now.plus(lease));
        String token = UUID.randomUUID().toString();
        try {
            return SqliteSupport.inImmediateTx(
                    dataSource, c -> claimDue(c, publisher, limit, nowStr, lockedUntilStr, token));
        } catch (SQLException e) {
            throw new IllegalStateException("claimPending failed for " + publisher, e);
        }
    }

    private List<ClaimedDelivery> claimDue(
            Connection c,
            String publisher,
            int limit,
            String nowStr,
            String lockedUntilStr,
            String token)
            throws SQLException {
        List<PendingRow> rows = selectDue(c, publisher, limit, nowStr);
        if (rows.isEmpty()) {
            return List.of();
        }
        String updateSql =
                "UPDATE "
                        + outbox
                        + " SET attempts = attempts + 1, locked_until = ?, lease = ?"
                        + " WHERE event_id = ? AND publisher = ?";
        List<ClaimedDelivery> claimed = new ArrayList<>(rows.size());
        try (PreparedStatement ps = c.prepareStatement(updateSql)) {
            for (PendingRow row : rows) {
                ps.setString(1, lockedUntilStr);
                ps.setString(2, token);
                ps.setString(3, row.entry().eventId());
                ps.setString(4, row.entry().publisher());
                ps.executeUpdate();
                claimed.add(new ClaimedDelivery(row.entry(), row.attempts() + 1, token));
            }
        }
        return claimed;
    }

    private List<PendingRow> selectDue(Connection c, String publisher, int limit, String nowStr)
            throws SQLException {
        String sql =
                "SELECT event_id, publisher, type, report_id, payload, created_at, attempts FROM "
                        + outbox
                        + " WHERE publisher = ? AND state = 'pending' AND next_attempt_at <= ?"
                        + " AND locked_until <= ? ORDER BY created_at, event_id LIMIT ?";
        List<PendingRow> rows = new ArrayList<>();
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, publisher);
            ps.setString(2, nowStr);
            ps.setString(3, nowStr);
            ps.setInt(4, limit);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    rows.add(new PendingRow(toEntry(rs), rs.getInt(7)));
                }
            }
        }
        return rows;
    }

    private static OutboxEntry toEntry(ResultSet rs) throws SQLException {
        return new OutboxEntry(
                rs.getString(1),
                rs.getString(2),
                rs.getString(3),
                UUID.fromString(rs.getString(4)),
                rs.getString(5),
                SqliteSupport.parseInstant(rs.getString(6)));
    }

    private boolean mark(
            String eventId, String publisher, String lease, String set, String... values) {
        String sql =
                "UPDATE "
                        + outbox
                        + " SET "
                        + set
                        + ", locked_until = '"
                        + SqliteSupport.EPOCH
                        + "', lease = NULL"
                        + " WHERE event_id = ? AND publisher = ? AND state = 'pending'"
                        + " AND lease = ?";
        try (Connection c = SqliteSupport.openConnection(dataSource);
                PreparedStatement ps = c.prepareStatement(sql)) {
            int i = 1;
            for (String value : values) {
                ps.setString(i++, value);
            }
            ps.setString(i++, eventId);
            ps.setString(i++, publisher);
            ps.setString(i, lease);
            return ps.executeUpdate() > 0;
        } catch (SQLException e) {
            throw new IllegalStateException("could not record event " + eventId, e);
        }
    }

    @Override
    public boolean markDelivered(String eventId, String publisher, String lease, Instant at) {
        return mark(
                eventId,
                publisher,
                lease,
                "state = 'delivered', delivered_at = ?, next_attempt_at = NULL, last_error = NULL",
                SqliteSupport.formatInstant(at));
    }

    @Override
    public boolean markFailed(
            String eventId,
            String publisher,
            String lease,
            String lastError,
            Instant nextAttemptAt) {
        return mark(
                eventId,
                publisher,
                lease,
                "next_attempt_at = ?, last_error = ?",
                SqliteSupport.formatInstant(nextAttemptAt),
                lastError);
    }

    @Override
    public boolean markDead(
            String eventId, String publisher, String lease, String lastError, Instant at) {
        return mark(
                eventId,
                publisher,
                lease,
                "state = 'dead', dead_at = ?, next_attempt_at = NULL, last_error = ?",
                SqliteSupport.formatInstant(at),
                lastError);
    }

    @Override
    public boolean release(String eventId, String publisher, String lease) {
        return mark(eventId, publisher, lease, "attempts = attempts - 1");
    }

    @Override
    public int redrive(RedriveFilter filter, Instant now) {
        String sql =
                "UPDATE "
                        + outbox
                        + " SET state = 'pending', attempts = 0, next_attempt_at = ?,"
                        + " locked_until = '"
                        + SqliteSupport.EPOCH
                        + "', dead_at = NULL"
                        + " WHERE state = 'dead' AND (? IS NULL OR publisher = ?)"
                        + " AND (? IS NULL OR event_id = ?)";
        try (Connection c = SqliteSupport.openConnection(dataSource);
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, SqliteSupport.formatInstant(now));
            ps.setString(2, filter.publisher());
            ps.setString(3, filter.publisher());
            ps.setString(4, filter.eventId());
            ps.setString(5, filter.eventId());
            return ps.executeUpdate();
        } catch (SQLException e) {
            throw new IllegalStateException("redrive failed", e);
        }
    }

    @Override
    public int purgeDelivered(Instant before) {
        String sql = "DELETE FROM " + outbox + " WHERE state = 'delivered' AND delivered_at < ?";
        try (Connection c = SqliteSupport.openConnection(dataSource);
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, SqliteSupport.formatInstant(before));
            return ps.executeUpdate();
        } catch (SQLException e) {
            throw new IllegalStateException("purgeDelivered failed", e);
        }
    }

    @Override
    public OutboxStats outboxStats(String publisher) {
        String sql =
                "SELECT state, count(*), min(created_at) FROM "
                        + outbox
                        + " WHERE publisher = ? AND state IN ('pending', 'dead') GROUP BY state";
        long pending = 0;
        long dead = 0;
        Instant oldest = null;
        try (Connection c = SqliteSupport.openConnection(dataSource);
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, publisher);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    if ("pending".equals(rs.getString(1))) {
                        pending = rs.getLong(2);
                        String minCreated = rs.getString(3);
                        oldest = minCreated != null ? SqliteSupport.parseInstant(minCreated) : null;
                    } else {
                        dead = rs.getLong(2);
                    }
                }
            }
        } catch (SQLException e) {
            throw new IllegalStateException("outboxStats failed for " + publisher, e);
        }
        return new OutboxStats(pending, dead, oldest);
    }

    private record EventRow(String eventId, String publisher, String payload) {}

    /**
     * Keeps the reports but removes the reporter id, reply email, user agent and file list, scrubs
     * the same fields from waiting outbox events, and deletes rows from {@code filesTable} if
     * configured, all inside one {@code BEGIN IMMEDIATE} transaction.
     */
    @Override
    public AnonymizeResult anonymizeReporter(String reporterId) {
        try {
            return SqliteSupport.inImmediateTx(dataSource, c -> anonymizeInTx(c, reporterId));
        } catch (SQLException e) {
            // Never the user id: it ends up in logs.
            throw new IllegalStateException("anonymizeReporter failed", e);
        }
    }

    private AnonymizeResult anonymizeInTx(Connection c, String reporterId) throws SQLException {
        List<String> reportIds = new ArrayList<>();
        List<String> fileKeys = new ArrayList<>();
        collectReporterRows(c, reporterId, reportIds, fileKeys);
        if (reportIds.isEmpty()) {
            return new AnonymizeResult(0, List.of());
        }
        if (SqliteSupport.tableExists(c, outbox)) {
            anonymizeEvents(c, reporterId);
        }
        scrubReportRows(c, reporterId);
        if (filesTable != null && SqliteSupport.tableExists(c, filesTable)) {
            SqliteSupport.deleteInBatches(c, filesTable, "report_id", reportIds);
        }
        return new AnonymizeResult(reportIds.size(), fileKeys);
    }

    private void collectReporterRows(
            Connection c, String reporterId, List<String> reportIds, List<String> fileKeys)
            throws SQLException {
        String sql = "SELECT id, files FROM " + table + " WHERE reporter_id = ?";
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, reporterId);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    reportIds.add(rs.getString(1));
                    SqliteSupport.parseFiles(rs.getString(2)).forEach(f -> fileKeys.add(f.key()));
                }
            }
        }
    }

    private void scrubReportRows(Connection c, String reporterId) throws SQLException {
        String sql =
                "UPDATE "
                        + table
                        + " SET reporter_id = NULL, contact_email = NULL, user_agent = NULL,"
                        + " files = '[]' WHERE reporter_id = ?";
        try (PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, reporterId);
            ps.executeUpdate();
        }
    }

    private void anonymizeEvents(Connection c, String reporterId) throws SQLException {
        String readSql =
                "SELECT event_id, publisher, payload FROM "
                        + outbox
                        + " WHERE report_id IN (SELECT id FROM "
                        + table
                        + " WHERE reporter_id = ?)";
        List<EventRow> rows = new ArrayList<>();
        try (PreparedStatement ps = c.prepareStatement(readSql)) {
            ps.setString(1, reporterId);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    rows.add(
                            new EventRow(
                                    rs.getString(1),
                                    rs.getString(2),
                                    ReportEvents.anonymize(rs.getString(3))));
                }
            }
        }
        if (rows.isEmpty()) {
            return;
        }
        String updateSql =
                "UPDATE " + outbox + " SET payload = ? WHERE event_id = ? AND publisher = ?";
        try (PreparedStatement ps = c.prepareStatement(updateSql)) {
            for (EventRow row : rows) {
                ps.setString(1, row.payload());
                ps.setString(2, row.eventId());
                ps.setString(3, row.publisher());
                ps.executeUpdate();
            }
        }
    }

    /** Convert a result set row to a FeedbackReport. */
    private static FeedbackReport toReport(ResultSet rs) throws SQLException {
        UUID id = UUID.fromString(rs.getString("id"));
        String category = rs.getString("category");
        String message = rs.getString("message");
        String contactEmail = rs.getString("contact_email");
        String page = rs.getString("page");
        String reporterId = rs.getString("reporter_id");
        String userAgent = rs.getString("user_agent");
        String filesText = rs.getString("files");
        List<StoredFile> files =
                filesText != null ? SqliteSupport.parseFiles(filesText) : Collections.emptyList();
        String status = rs.getString("status");
        String createdAtText = rs.getString("created_at");
        String resolvedAtText = rs.getString("resolved_at");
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
                createdAtText != null ? SqliteSupport.parseInstant(createdAtText) : Instant.now(),
                resolvedAtText != null ? SqliteSupport.parseInstant(resolvedAtText) : null,
                resolution);
    }
}
