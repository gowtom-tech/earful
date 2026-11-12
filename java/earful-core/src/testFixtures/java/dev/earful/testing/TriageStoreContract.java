package dev.earful.testing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import dev.earful.AnonymizeResult;
import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.StoredFile;
import dev.earful.TriageStore;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;

/**
 * The behaviour every triage store must have, the same cases as .NET's TriageStoreTests: extend it
 * and return a fresh store from {@link #createStore()}.
 */
public abstract class TriageStoreContract {
    /** A new, empty store. */
    protected abstract TriageStore createStore() throws Exception;

    /** A report as a store receives it; times in milliseconds, which every database keeps. */
    protected static FeedbackReport report(@Nullable String reporterId, String status, Instant at) {
        UUID id = UUID.randomUUID();
        return new FeedbackReport(
                id,
                "bug",
                "It broke",
                "me@example.com",
                "/checkout",
                reporterId,
                "Test/1.0",
                List.of(new StoredFile(id + "/1.png", "image/png", 64)),
                status,
                at.truncatedTo(ChronoUnit.MILLIS),
                null,
                null);
    }

    private static FeedbackReport report() {
        return report(null, FeedbackStatus.NEW, Instant.now());
    }

    @Test
    void saves_and_finds_a_report_by_full_id_and_short_ref() throws Exception {
        TriageStore store = createStore();
        FeedbackReport report = report();
        store.save(report);
        assertThat(store.find(report.id().toString())).contains(report);
        assertThat(store.find(report.shortRef()).map(FeedbackReport::id)).contains(report.id());
        assertThat(store.find("ffffffff")).isEmpty();
        assertThat(store.find("not hex")).isEmpty();
    }

    @Test
    void refuses_a_duplicate_id() throws Exception {
        TriageStore store = createStore();
        FeedbackReport report = report();
        store.save(report);
        assertThatThrownBy(() -> store.save(report)).isInstanceOf(RuntimeException.class);
    }

    @Test
    void lists_newest_first_filtered_by_status() throws Exception {
        TriageStore store = createStore();
        Instant now = Instant.now();
        FeedbackReport older = report(null, FeedbackStatus.NEW, now.minus(Duration.ofMinutes(2)));
        FeedbackReport newer = report(null, FeedbackStatus.NEW, now.minus(Duration.ofMinutes(1)));
        FeedbackReport done = report(null, FeedbackStatus.ADDRESSED, now);
        for (FeedbackReport r : List.of(older, newer, done)) {
            store.save(r);
        }
        assertThat(store.list(null, 50))
                .extracting(FeedbackReport::id)
                .containsExactly(done.id(), newer.id(), older.id());
        assertThat(store.list(FeedbackStatus.NEW, 50))
                .extracting(FeedbackReport::id)
                .containsExactly(newer.id(), older.id());
        assertThat(store.list(null, 1)).hasSize(1);
    }

    @Test
    void sets_and_clears_the_triage_state() throws Exception {
        TriageStore store = createStore();
        FeedbackReport report = report();
        store.save(report);
        assertThat(store.setStatus(report.id(), FeedbackStatus.ADDRESSED, "shipped in 1.2.0", null))
                .isTrue();
        FeedbackReport found = store.find(report.id().toString()).orElseThrow();
        assertThat(found.status()).isEqualTo(FeedbackStatus.ADDRESSED);
        assertThat(found.resolution()).isEqualTo("shipped in 1.2.0");
        assertThat(found.resolvedAt()).isNotNull();
        assertThat(store.setStatus(report.id(), FeedbackStatus.NEW, null, null)).isTrue();
        assertThat(store.find(report.id().toString()).orElseThrow().resolvedAt()).isNull();
        assertThat(store.setStatus(UUID.randomUUID(), FeedbackStatus.DISMISSED, null, null))
                .isFalse();
    }

    @Test
    void keeps_in_progress_open_and_treats_declined_as_resolved() throws Exception {
        TriageStore store = createStore();
        FeedbackReport report = report();
        store.save(report);
        assertThat(
                        store.setStatus(
                                report.id(), FeedbackStatus.IN_PROGRESS, "draft PR opened", null))
                .isTrue();
        FeedbackReport working = store.find(report.id().toString()).orElseThrow();
        assertThat(working.status()).isEqualTo("in_progress");
        assertThat(working.resolution()).isEqualTo("draft PR opened");
        assertThat(working.resolvedAt()).isNull();
        assertThat(store.list(FeedbackStatus.IN_PROGRESS, 200))
                .extracting(FeedbackReport::id)
                .contains(report.id());
        assertThat(store.setStatus(report.id(), FeedbackStatus.DECLINED, "not worth doing", null))
                .isTrue();
        FeedbackReport declined = store.find(report.id().toString()).orElseThrow();
        assertThat(declined.status()).isEqualTo("declined");
        assertThat(declined.resolution()).isEqualTo("not worth doing");
        assertThat(declined.resolvedAt()).isNotNull();
        assertThat(store.list(FeedbackStatus.DECLINED, 200))
                .extracting(FeedbackReport::id)
                .contains(report.id());
    }

    @Test
    void anonymizes_a_reporter_but_keeps_the_reports_and_triage() throws Exception {
        TriageStore store = createStore();
        FeedbackReport mine = report("user-1", FeedbackStatus.NEW, Instant.now());
        FeedbackReport theirs = report("user-2", FeedbackStatus.NEW, Instant.now());
        store.save(mine);
        store.save(theirs);
        store.setStatus(mine.id(), FeedbackStatus.ADDRESSED, "fixed", null);

        AnonymizeResult result = store.anonymizeReporter("user-1");
        assertThat(result.reports()).isEqualTo(1);
        assertThat(result.fileKeys()).containsExactly(mine.id() + "/1.png");
        FeedbackReport kept = store.find(mine.id().toString()).orElseThrow();
        assertThat(kept.reporterId()).isNull();
        assertThat(kept.contactEmail()).isNull();
        assertThat(kept.userAgent()).isNull();
        assertThat(kept.files()).isEmpty();
        assertThat(kept.message()).isEqualTo("It broke");
        assertThat(kept.status()).isEqualTo(FeedbackStatus.ADDRESSED);
        assertThat(kept.resolution()).isEqualTo("fixed");
        assertThat(store.find(theirs.id().toString()).orElseThrow().reporterId())
                .isEqualTo("user-2");
    }
}
