package dev.earful.postgres;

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
import java.io.StringReader;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.function.Function;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * Reports in a PostgreSQL table, the same table @earful-dev/postgres and Earful.PostgreSql use
 * (their {@code schemaSql}): ids as uuid, files as jsonb array of {@code {key, contentType, size}},
 * times as timestamptz. Run {@link #ensureSchema()} once, or put {@link #schemaSql()} in your own
 * migrations (Flyway, Liquibase).
 *
 * <p>It is also an event outbox (docs/events.md), in the same {@code feedback_outbox} table as the
 * other implementations: a report or status change and its outbox rows are written by one SQL
 * statement, which is one transaction; claims use {@code FOR UPDATE SKIP LOCKED} with a lease.
 */
public final class PostgresFeedbackStore implements OutboxStore {
    private static final String EPOCH = "'1970-01-01T00:00:00.000Z'";
    private static final int STATUS_RETRIES = 10;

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
     * A store in {@code table}, which may name a schema ({@code feedback.reports}). Its outbox is
     * {@code feedback_outbox} next to the default {@code feedback_reports}, and {@code
     * <table>_outbox} next to any other table, as in the other implementations.
     *
     * @throws IllegalArgumentException for a name that is not a plain, optionally qualified
     *     identifier
     */
    public PostgresFeedbackStore(DataSource dataSource, String table) {
        this(
                dataSource,
                table,
                "feedback_reports".equals(table) ? "feedback_outbox" : table + "_outbox");
    }

    /**
     * A store in {@code table} with its event outbox in {@code outboxTable}; both may name a
     * schema. Either name must be a plain identifier, or an IllegalArgumentException says which.
     */
    public PostgresFeedbackStore(DataSource dataSource, String table, String outboxTable) {
        for (String name : List.of(table, outboxTable)) {
            if (!TABLE.matcher(name).matches()) {
                throw new IllegalArgumentException("Not a plain table name: " + name);
            }
        }
        this.dataSource = dataSource;
        this.table = table;
        this.indexName = table.replace('.', '_') + "_status_created_idx";
        this.outbox = outboxTable;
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
                + "  locked_until timestamptz NOT NULL DEFAULT "
                + EPOCH
                + ",\n"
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

    private String insertReport() {
        return "INSERT INTO "
                + table
                + " (id, category, message, contact_email, page, reporter_id, user_agent, files, status, created_at, resolved_at, resolution)"
                + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    }

    @Override
    public void save(FeedbackReport report) {
        saveWithEvents(report, List.of());
    }

    /** One statement: the report and its deliveries are written together or not at all. */
    @Override
    public void saveWithEvents(FeedbackReport report, List<OutboxEntry> entries) {
        String sql =
                entries.isEmpty()
                        ? insertReport()
                        : "WITH r AS (" + insertReport() + " RETURNING id) " + insertEntries("r");
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            bindReport(ps, report);
            if (!entries.isEmpty()) {
                bindEntries(c, ps, 13, entries);
            }
            ps.executeUpdate();
        } catch (SQLException e) {
            throw new IllegalStateException("save failed for report " + report.id(), e);
        }
    }

    private static void bindReport(PreparedStatement ps, FeedbackReport report)
            throws SQLException {
        ps.setObject(1, report.id());
        ps.setString(2, report.category());
        ps.setString(3, report.message());
        ps.setString(4, report.contactEmail());
        ps.setString(5, report.page());
        ps.setString(6, report.reporterId());
        ps.setString(7, report.userAgent());
        ps.setObject(8, filesToJson(report.files()), java.sql.Types.OTHER);
        ps.setString(9, report.status());
        ps.setObject(10, toOffsetDateTime(report.createdAt()));
        ps.setObject(
                11, report.resolvedAt() == null ? null : toOffsetDateTime(report.resolvedAt()));
        ps.setString(12, report.resolution());
    }

    /**
     * Inserts the deliveries bound by {@link #bindEntries} for the report row {@code from} returns,
     * due at once.
     */
    private String insertEntries(String from) {
        return "INSERT INTO "
                + outbox
                + " (event_id, publisher, report_id, type, payload, next_attempt_at, created_at)"
                + " SELECT e.event_id, e.publisher, "
                + from
                + ".id, e.type, e.payload, e.created_at, e.created_at FROM "
                + from
                + ", unnest(?::text[], ?::text[], ?::text[], ?::text[], ?::timestamptz[])"
                + " AS e(event_id, publisher, type, payload, created_at)";
    }

    /** The deliveries as five parallel arrays, from parameter {@code first} on. */
    private static void bindEntries(
            Connection c, PreparedStatement ps, int first, List<OutboxEntry> entries)
            throws SQLException {
        List<Function<OutboxEntry, Object>> columns =
                List.of(
                        OutboxEntry::eventId,
                        OutboxEntry::publisher,
                        OutboxEntry::type,
                        OutboxEntry::payload,
                        e -> toOffsetDateTime(e.createdAt()));
        for (int i = 0; i < columns.size(); i++) {
            Object[] values = entries.stream().map(columns.get(i)).toArray();
            String type = i == columns.size() - 1 ? "timestamptz" : "text";
            ps.setArray(first + i, c.createArrayOf(type, values));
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

    /**
     * Records a decision without an event (the store {@code EventingStore.wrap} returns writes
     * those). It needs neither the change count nor the outbox, so it works on a table the events
     * migration has not reached.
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
        String sql =
                "UPDATE "
                        + table
                        + " SET status = ?, resolution = ?,"
                        + " resolved_at = CASE WHEN ? IN ('new', 'in_progress') THEN NULL ELSE now() END"
                        + " WHERE id = ?";
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, status);
            ps.setString(2, resolution);
            ps.setString(3, status);
            ps.setObject(4, id);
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

    /** The status and change count as read, before a change. */
    private record Current(String status, int count) {}

    /**
     * Optimistic: reads the status and change count, then updates only if neither moved, in the
     * same statement as the deliveries, so the previous status and the sequence are exact.
     *
     * @throws IllegalArgumentException for a status this version does not know
     * @throws IllegalStateException when the status kept changing underneath
     */
    @Override
    public boolean setStatusWithEvents(
            UUID id,
            String status,
            @Nullable String resolution,
            Function<StatusChange, List<OutboxEntry>> entries) {
        requireKnown(status);
        for (int attempt = 0; attempt < STATUS_RETRIES; attempt++) {
            Current current = current(id);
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
            if (changeIf(id, status, resolution, changedAt, current, written)) {
                return true;
            }
        }
        throw new IllegalStateException(
                "The status of report " + id + " kept changing underneath; try again.");
    }

    private @Nullable Current current(UUID id) {
        String sql = "SELECT status, status_change_count FROM " + table + " WHERE id = ?";
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setObject(1, id);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next() ? new Current(rs.getString(1), rs.getInt(2)) : null;
            }
        } catch (SQLException e) {
            throw new IllegalStateException("setStatus failed for " + id, e);
        }
    }

    /** Applies the change and writes its deliveries, if the report is still as {@code read}. */
    private boolean changeIf(
            UUID id,
            String status,
            @Nullable String resolution,
            Instant changedAt,
            Current read,
            List<OutboxEntry> written) {
        String update =
                "UPDATE "
                        + table
                        + " SET status = ?, resolution = ?, resolved_at = ?, status_change_count = ?"
                        + " WHERE id = ? AND status = ? AND status_change_count = ? RETURNING id";
        String sql =
                written.isEmpty() ? update : "WITH u AS (" + update + ") " + insertEntries("u");
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, status);
            ps.setString(2, resolution);
            ps.setObject(3, FeedbackStatus.isOpen(status) ? null : toOffsetDateTime(changedAt));
            ps.setInt(4, written.isEmpty() ? read.count() : read.count() + 1);
            ps.setObject(5, id);
            ps.setString(6, read.status());
            ps.setInt(7, read.count());
            if (written.isEmpty()) {
                try (ResultSet rs = ps.executeQuery()) {
                    return rs.next();
                }
            }
            bindEntries(c, ps, 8, written);
            return ps.executeUpdate() > 0;
        } catch (SQLException e) {
            throw new IllegalStateException("setStatus failed for " + id, e);
        }
    }

    /**
     * Leases due deliveries with FOR UPDATE SKIP LOCKED, so concurrent relays each take different
     * rows and never wait on each other.
     */
    @Override
    public List<ClaimedDelivery> claimPending(
            String publisher, int limit, Instant now, Duration lease) {
        String sql =
                "UPDATE "
                        + outbox
                        + " AS o SET attempts = o.attempts + 1, locked_until = ?, lease = ?"
                        + " FROM (SELECT event_id, publisher FROM "
                        + outbox
                        + " WHERE publisher = ? AND state = 'pending' AND next_attempt_at <= ? AND locked_until <= ?"
                        + " ORDER BY created_at, event_id LIMIT ? FOR UPDATE SKIP LOCKED) AS due"
                        + " WHERE o.event_id = due.event_id AND o.publisher = due.publisher"
                        + " RETURNING o.event_id, o.publisher, o.type, o.report_id, o.payload, o.created_at, o.attempts";
        String token = UUID.randomUUID().toString();
        List<ClaimedDelivery> claimed = new ArrayList<>();
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setObject(1, toOffsetDateTime(now.plus(lease)));
            ps.setString(2, token);
            ps.setString(3, publisher);
            ps.setObject(4, toOffsetDateTime(now));
            ps.setObject(5, toOffsetDateTime(now));
            ps.setInt(6, limit);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    claimed.add(new ClaimedDelivery(toEntry(rs), rs.getInt(7), token));
                }
            }
        } catch (SQLException e) {
            throw new IllegalStateException("claimPending failed for " + publisher, e);
        }
        claimed.sort(
                Comparator.comparing((ClaimedDelivery d) -> d.entry().createdAt())
                        .thenComparing(d -> d.entry().eventId()));
        return claimed;
    }

    private static OutboxEntry toEntry(ResultSet rs) throws SQLException {
        return new OutboxEntry(
                rs.getString(1),
                rs.getString(2),
                rs.getString(3),
                rs.getObject(4, UUID.class),
                rs.getString(5),
                rs.getObject(6, OffsetDateTime.class).toInstant());
    }

    /**
     * Updates the delivery only while it is pending under {@code lease}, then unlocks it; {@code
     * set}'s parameters are {@code values}.
     */
    private boolean mark(
            String eventId, String publisher, String lease, String set, Object... values) {
        String sql =
                "UPDATE "
                        + outbox
                        + " SET "
                        + set
                        + ", locked_until = "
                        + EPOCH
                        + ", lease = NULL"
                        + " WHERE event_id = ? AND publisher = ? AND state = 'pending' AND lease = ?";
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            int i = 1;
            for (Object value : values) {
                ps.setObject(i++, value);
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
                toOffsetDateTime(at));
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
                toOffsetDateTime(nextAttemptAt),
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
                toOffsetDateTime(at),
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
                        + " SET state = 'pending', attempts = 0, next_attempt_at = ?, locked_until = "
                        + EPOCH
                        + ", dead_at = NULL"
                        + " WHERE state = 'dead' AND (?::text IS NULL OR publisher = ?)"
                        + " AND (?::text IS NULL OR event_id = ?)";
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setObject(1, toOffsetDateTime(now));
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
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setObject(1, toOffsetDateTime(before));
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
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, publisher);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    if ("pending".equals(rs.getString(1))) {
                        pending = rs.getLong(2);
                        oldest = rs.getObject(3, OffsetDateTime.class).toInstant();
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

    /**
     * Keeps the reports but removes the reporter id, reply email, user agent and file list, and the
     * same from their events still in the outbox. Events first: once the reports forget their
     * reporter, nothing finds these events by reporter again, so a failure there leaves the reports
     * as they were for a retry to find.
     */
    @Override
    public AnonymizeResult anonymizeReporter(String reporterId) {
        // Without the outbox table (events never set up) there are no events to scrub, and
        // account deletion must not fail for it.
        boolean events = outboxExists();
        if (events) {
            anonymizeEvents(
                    "SELECT id FROM " + table + " WHERE reporter_id = ?",
                    (c, ps) -> ps.setString(1, reporterId));
        }
        List<String> fileKeys = new ArrayList<>();
        List<UUID> ids = new ArrayList<>();
        // The CTE reads the file lists before the update clears them.
        String sql =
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
                PreparedStatement ps = c.prepareStatement(sql)) {
            ps.setString(1, reporterId);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    parseFiles(rs.getString(1)).forEach(f -> fileKeys.add(f.key()));
                    ids.add(rs.getObject(2, UUID.class));
                }
            }
        } catch (SQLException e) {
            // Never the user id: it ends up in logs.
            throw new IllegalStateException("anonymizeReporter failed", e);
        }
        // Again, for events written between the two statements.
        if (events && !ids.isEmpty()) {
            anonymizeEvents(
                    "SELECT unnest(?::uuid[])",
                    (c, ps) -> ps.setArray(1, c.createArrayOf("uuid", ids.toArray())));
        }
        return new AnonymizeResult(ids.size(), fileKeys);
    }

    private boolean outboxExists() {
        try (Connection c = dataSource.getConnection();
                PreparedStatement ps = c.prepareStatement("SELECT to_regclass(?) IS NOT NULL")) {
            ps.setString(1, outbox);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next() && rs.getBoolean(1);
            }
        } catch (SQLException e) {
            throw new IllegalStateException("anonymizeReporter failed", e);
        }
    }

    /** Binds a statement's parameters. */
    @FunctionalInterface
    private interface Binder {
        void bind(Connection c, PreparedStatement ps) throws SQLException;
    }

    /**
     * Events still in the outbox for the reports {@code reports} selects lose the same fields. The
     * payloads are rebuilt in the form every implementation writes, which SQL cannot do, so this
     * reads, rewrites and updates them. Running it again is harmless.
     */
    private void anonymizeEvents(String reports, Binder reportsBinder) {
        String read =
                "SELECT event_id, publisher, payload FROM "
                        + outbox
                        + " WHERE report_id IN ("
                        + reports
                        + ")";
        String update =
                "UPDATE "
                        + outbox
                        + " AS o SET payload = s.payload"
                        + " FROM unnest(?::text[], ?::text[], ?::text[]) AS s(event_id, publisher, payload)"
                        + " WHERE o.event_id = s.event_id AND o.publisher = s.publisher";
        List<String> eventIds = new ArrayList<>();
        List<String> publishers = new ArrayList<>();
        List<String> payloads = new ArrayList<>();
        try (Connection c = dataSource.getConnection()) {
            try (PreparedStatement ps = c.prepareStatement(read)) {
                reportsBinder.bind(c, ps);
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        eventIds.add(rs.getString(1));
                        publishers.add(rs.getString(2));
                        payloads.add(ReportEvents.anonymize(rs.getString(3)));
                    }
                }
            }
            if (eventIds.isEmpty()) {
                return;
            }
            try (PreparedStatement ps = c.prepareStatement(update)) {
                ps.setArray(1, c.createArrayOf("text", eventIds.toArray()));
                ps.setArray(2, c.createArrayOf("text", publishers.toArray()));
                ps.setArray(3, c.createArrayOf("text", payloads.toArray()));
                ps.executeUpdate();
            }
        } catch (SQLException e) {
            throw new IllegalStateException("anonymizeReporter failed", e);
        }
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
        skipWhitespace(p);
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
        skipWhitespace(p);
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

        /** Reads {@code expected}, after any whitespace (jsonb prints a space after , and :). */
        void expect(char expected) throws java.io.IOException {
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
