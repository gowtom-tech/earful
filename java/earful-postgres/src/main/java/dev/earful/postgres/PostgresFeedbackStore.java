package dev.earful.postgres;

import dev.earful.AnonymizeResult;
import dev.earful.FeedbackReport;
import dev.earful.StatusChangeDetails;
import dev.earful.TriageStore;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * Reports in a PostgreSQL table, the same table @earful/postgres and Earful.PostgreSql use (their
 * {@code schemaSql}): ids as uuid, files as a jsonb array of {@code {key, contentType, size}},
 * times as timestamptz. Run {@link #ensureSchema()} once, or put {@link #schemaSql()} in your own
 * migrations (Flyway, Liquibase).
 */
public final class PostgresFeedbackStore implements TriageStore {
    /** A table name, optionally schema-qualified: letters, digits and underscores only. */
    private static final Pattern TABLE =
            Pattern.compile("[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)?");

    private final DataSource dataSource;
    private final String table;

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
    }

    /**
     * The DDL for the reports table and its outbox, the same as the other implementations'.
     * Idempotent.
     */
    public String schemaSql() {
        throw new UnsupportedOperationException(
                "not implemented yet (" + dataSource.hashCode() + table + ")");
    }

    /** Runs {@link #schemaSql()}. */
    public void ensureSchema() {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public void save(FeedbackReport report) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public List<FeedbackReport> list(@Nullable String status, int limit) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public Optional<FeedbackReport> find(String idOrPrefix) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public boolean setStatus(
            UUID id,
            String status,
            @Nullable String resolution,
            @Nullable StatusChangeDetails details) {
        throw new UnsupportedOperationException("not implemented yet");
    }

    @Override
    public AnonymizeResult anonymizeReporter(String reporterId) {
        throw new UnsupportedOperationException("not implemented yet");
    }
}
