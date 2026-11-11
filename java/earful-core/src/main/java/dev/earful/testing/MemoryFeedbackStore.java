package dev.earful.testing;

import dev.earful.AnonymizeResult;
import dev.earful.FeedbackReport;
import dev.earful.StatusChangeDetails;
import dev.earful.TriageStore;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.jspecify.annotations.Nullable;

/** Reports in memory. {@link #reports} is public so tests can look inside. */
public final class MemoryFeedbackStore implements TriageStore {
    /** Every stored report by id. */
    public final Map<UUID, FeedbackReport> reports = new ConcurrentHashMap<>();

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
