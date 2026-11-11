package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import dev.earful.testing.MemoryFeedbackStore;
import dev.earful.testing.RecordingNotifier;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

/**
 * Port of dotnet/tests/Earful.Tests/SpamTests.cs.
 *
 * <p>Skipped from .NET: Turnstile tests – the Java API does not include TurnstileChallengeVerifier.
 */
class SpamTest {

    private final MemoryFeedbackStore store = new MemoryFeedbackStore();
    private final RecordingNotifier notifier = new RecordingNotifier();

    private FeedbackService service(ChallengeVerifier challenge) {
        return FeedbackService.builder(store)
                .notifiers(List.of(notifier))
                .dispatcher(NotificationDispatcher.INLINE)
                .challenge(challenge)
                .build();
    }

    /** A verifier that delegates to a function and records its calls. */
    private static class Verifier implements ChallengeVerifier {
        private final java.util.function.BiFunction<String, String, Boolean> answer;
        final List<Calls> calls = new ArrayList<>();

        Verifier(java.util.function.BiFunction<String, String, Boolean> answer) {
            this.answer = answer;
        }

        @Override
        public boolean verify(String token, String remoteIp) {
            calls.add(new Calls(token, remoteIp));
            return answer.apply(token, remoteIp);
        }

        record Calls(String token, String remoteIp) {}
    }

    @Test
    void a_filled_honeypot_gets_a_success_with_a_made_up_id_and_nothing_is_stored_or_notified() {
        var result =
                service(null)
                        .submit(
                                new RawSubmission(
                                        null,
                                        "Cheap followers",
                                        null,
                                        null,
                                        List.of(),
                                        "https://spam.example",
                                        null),
                                SubmissionContext.ANONYMOUS);

        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        var accepted = (SubmitResult.Accepted) result;
        var id = accepted.id();
        assertThat(store.reports.get(id)).isNull();
        assertThat(notifier.notifications).isEmpty();
    }

    @Test
    void the_honeypot_is_decided_before_the_human_check_and_whitespace_is_empty() {
        var verifier = new Verifier((t, ip) -> true);
        // Honeypot filled → accepted without calling verifier.
        var result =
                service(verifier)
                        .submit(
                                new RawSubmission(null, "x", null, null, List.of(), "y", null),
                                SubmissionContext.ANONYMOUS);
        assertThat(result).isInstanceOf(SubmitResult.Accepted.class);
        assertThat(verifier.calls).isEmpty();

        // Whitespace website → empty → not a honeypot; goes through verifier.
        var realResult =
                service(null)
                        .submit(
                                new RawSubmission(null, "Real", null, null, List.of(), "   ", null),
                                SubmissionContext.ANONYMOUS);
        assertThat(realResult).isInstanceOf(SubmitResult.Accepted.class);
        var real =
                (SubmitResult.Accepted)
                        service(null)
                                .submit(
                                        new RawSubmission(
                                                null, "Real", null, null, List.of(), "   ", null),
                                        SubmissionContext.ANONYMOUS);
        assertThat(store.reports.get(real.id())).isNotNull();
    }

    @Test
    void the_human_check_asks_with_the_token_and_address_and_refuses_what_it_refuses() {
        var verifier = new Verifier((token, ip) -> "pass".equals(token));

        var refused =
                (SubmitResult.Invalid)
                        service(verifier)
                                .submit(
                                        new RawSubmission(
                                                null, "hi", null, null, List.of(), null, "nope"),
                                        new SubmissionContext(null, null, null, "203.0.113.7"));

        assertThat(refused).isInstanceOf(SubmitResult.Invalid.class);
        assertThat(refused.errors().get("challenge"))
                .containsExactly("Please confirm you're a person and try again.");
        assertThat(verifier.calls).containsExactly(new Verifier.Calls("nope", "203.0.113.7"));

        var ok =
                (SubmitResult.Accepted)
                        service(verifier)
                                .submit(
                                        new RawSubmission(
                                                null, "hi", null, null, List.of(), null, "pass"),
                                        SubmissionContext.ANONYMOUS);
        assertThat(ok).isInstanceOf(SubmitResult.Accepted.class);
        assertThat(store.reports.get(ok.id())).isNotNull();
    }

    @Test
    void no_token_is_refused_without_asking_and_a_throwing_verifier_is_a_refusal() {
        var verifier =
                new Verifier(
                        (t, ip) -> {
                            throw new RuntimeException("Cloudflare down");
                        });

        // No token → refused without calling verifier.
        var result =
                service(verifier)
                        .submit(
                                new RawSubmission(null, "hi", null, null, List.of(), null, null),
                                SubmissionContext.ANONYMOUS);
        assertThat(result).isInstanceOf(SubmitResult.Invalid.class);
        assertThat(verifier.calls).isEmpty();

        // With token → verifier is called; its exception → refused.
        var refused =
                service(verifier)
                        .submit(
                                new RawSubmission(null, "hi", null, null, List.of(), null, "t"),
                                SubmissionContext.ANONYMOUS);
        assertThat(refused).isInstanceOf(SubmitResult.Invalid.class);
        assertThat(verifier.calls).hasSize(1);
    }

    @Test
    void an_invalid_report_is_refused_for_its_own_faults_before_any_network_call() {
        var verifier = new Verifier((t, ip) -> true);
        var result =
                service(verifier)
                        .submit(
                                new RawSubmission(null, "", null, null, List.of(), null, "pass"),
                                SubmissionContext.ANONYMOUS);
        assertThat(result).isInstanceOf(SubmitResult.Invalid.class);
        var errors = ((SubmitResult.Invalid) result).errors();
        assertThat(errors).containsKey("message");
        assertThat(verifier.calls).isEmpty();
    }
}
