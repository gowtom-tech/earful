package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;

/** docs/contract.md, "The request" and "Files": the same cases as the .NET validation tests. */
class ValidationTest {
    private static final int MIB = 1024 * 1024;

    private static RawSubmission raw(
            @Nullable String message, @Nullable String email, List<byte[]> files) {
        return new RawSubmission(null, message, email, null, files, null, null);
    }

    private static ValidationOutcome validate(RawSubmission raw) {
        return FeedbackValidator.validate(
                raw, FeedbackLimits.DEFAULT, Map.of(), AttachmentOptions.DEFAULT);
    }

    private static FeedbackValidator.FilesOutcome files(byte[]... files) {
        return FeedbackValidator.validateFiles(
                List.of(files), FeedbackLimits.DEFAULT, Map.of(), AttachmentOptions.DEFAULT);
    }

    @Test
    void accepts_a_minimal_report_and_normalises_it() {
        ValidationOutcome outcome = validate(raw("  It broke  ", null, List.of()));
        assertThat(outcome.isValid()).isTrue();
        assertThat(outcome.value())
                .isEqualTo(new ValidSubmission("other", "It broke", null, null, List.of()));
        assertThat(outcome.errors()).isEmpty();
    }

    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {"   "})
    void requires_a_message(@Nullable String message) {
        assertThat(validate(raw(message, null, List.of())).errors().get("message"))
                .containsExactly("Please tell us what happened.");
    }

    @Test
    void caps_the_message_after_trimming() {
        assertThat(validate(raw(" " + "a".repeat(2000) + " ", null, List.of())).isValid()).isTrue();
        assertThat(validate(raw("a".repeat(2001), null, List.of())).errors().get("message"))
                .containsExactly("Please keep it under 2000 characters.");
    }

    @Test
    void counts_the_message_in_utf16_code_units() {
        // Each emoji is two UTF-16 code units: 1000 of them are exactly the limit, 1001 are over.
        assertThat(validate(raw("😀".repeat(1000), null, List.of())).isValid()).isTrue();
        assertThat(validate(raw("😀".repeat(1000) + "a", null, List.of())).isValid()).isFalse();
    }

    @ParameterizedTest
    @ValueSource(strings = {"a@b.co", "first.last+tag@sub.example.ie", "  spaced@example.com  "})
    void accepts_addresses(String email) {
        assertThat(validate(raw("x", email, List.of())).value().contactEmail())
                .isEqualTo(email.trim());
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "nope",
                "a@b",
                "a b@c.de",
                "<a@b.co>",
                "a@b.co, c@d.ef",
                "a@@b.co",
                "@b.co",
                "a@b.\nco"
            })
    void refuses_addresses(String email) {
        assertThat(validate(raw("x", email, List.of())).errors().get("contactEmail"))
                .containsExactly("That doesn't look like an email address.");
    }

    @Test
    void a_blank_address_is_none() {
        assertThat(validate(raw("x", "   ", List.of())).value().contactEmail()).isNull();
    }

    @Test
    void refuses_overlong_addresses() {
        assertThat(validate(raw("x", "a".repeat(315) + "@b.com", List.of())).isValid()).isFalse();
    }

    @Test
    void reports_file_errors_first_then_text_errors() {
        ValidationOutcome outcome = validate(raw("", "bad", List.of(new byte[] {1, 2, 3})));
        assertThat(outcome.errors().keySet())
                .containsExactly("files[0]", "message", "contactEmail");
        assertThat(outcome.value()).isNull();
    }

    @ParameterizedTest
    @CsvSource({"bug, bug", "' IDEA ', idea", "praise, other", ", other"})
    void normalises_categories(@Nullable String input, String expected) {
        assertThat(FeedbackValidator.normaliseCategory(input, FeedbackLimits.DEFAULT.categories()))
                .isEqualTo(expected);
    }

    @ParameterizedTest
    @CsvSource({
        "/pricing, /pricing",
        "/search?q=secret#top, /search",
        "/a#b?c, /a",
        "https://evil.example/x, ",
        "//evil.example/x, ",
        "pricing, ",
        "'', ",
        "'  /spaced  ', /spaced",
    })
    void normalises_pages(String input, @Nullable String expected) {
        assertThat(FeedbackValidator.normalisePage(input, 200)).isEqualTo(expected);
    }

    @Test
    void cuts_pages_to_the_limit() {
        assertThat(FeedbackValidator.normalisePage("/" + "a".repeat(300), 200)).hasSize(200);
    }

    @Test
    void accepts_three_files_typed_by_bytes() {
        FeedbackValidator.FilesOutcome outcome =
                files(
                        Samples.of(FileKind.PNG),
                        Samples.of(FileKind.JPEG),
                        Samples.of(FileKind.WEBM));
        assertThat(outcome.errors()).isEmpty();
        assertThat(outcome.accepted())
                .extracting(AcceptedFile::contentType)
                .containsExactly("image/png", "image/jpeg", "video/webm");
        assertThat(outcome.accepted())
                .extracting(AcceptedFile::extension)
                .containsExactly("png", "jpg", "webm");
        assertThat(outcome.accepted()).extracting(AcceptedFile::index).containsExactly(0, 1, 2);
    }

    @Test
    void keeps_the_sanitized_bytes() {
        byte[] withZip = Contract.bytes("sanitize/cases/png-appended-zip.input");
        byte[] golden = Contract.bytes("sanitize/cases/png-appended-zip.output");
        assertThat(files(withZip).accepted().get(0).bytes()).isEqualTo(golden);
    }

    @Test
    void refuses_all_files_when_one_is_refused() {
        FeedbackValidator.FilesOutcome outcome =
                files(
                        Samples.of(FileKind.PNG),
                        "<svg/>".getBytes(StandardCharsets.US_ASCII),
                        new byte[0]);
        assertThat(outcome.accepted()).isEmpty();
        assertThat(outcome.errors().get("files[1]"))
                .containsExactly(
                        "Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached.");
        assertThat(outcome.errors().get("files[2]")).containsExactly("That file is empty.");
    }

    @Test
    void enforces_count_size_video_and_total_limits() {
        byte[] png = Samples.of(FileKind.PNG);
        assertThat(files(png, png, png, png).errors().get("files"))
                .containsExactly("Please attach at most 3 files.");
        assertThat(files(Samples.sized(FileKind.PNG, 3 * MIB)).errors()).isEmpty();
        assertThat(files(Samples.sized(FileKind.PNG, 3 * MIB + 1)).errors().get("files[0]"))
                .containsExactly("Pictures can be up to 3 MB.");
        assertThat(files(Samples.sized(FileKind.MP4, 8 * MIB + 1)).errors().get("files[0]"))
                .containsExactly("Videos can be up to 8 MB.");
        assertThat(
                        files(Samples.of(FileKind.WEBM), Samples.of(FileKind.MP4))
                                .errors()
                                .get("files[1]"))
                .containsExactly("Only one video per report.");
        assertThat(
                        files(
                                        Samples.sized(FileKind.MP4, 7 * MIB),
                                        Samples.sized(FileKind.PNG, 3 * MIB))
                                .errors()
                                .get("files"))
                .containsExactly("Attachments can be up to 9.5 MB in total.");
    }

    @Test
    void reports_a_structural_refusal_with_its_message() {
        byte[] truncated = Contract.bytes("sanitize/cases/png-truncated.input");
        assertThat(files(truncated).errors().get("files[0]"))
                .containsExactly("That file is damaged or incomplete.");
    }

    @Test
    void refuses_videos_when_the_server_does() {
        AttachmentOptions noVideo = new AttachmentOptions(false, false, false, false, false);
        assertThat(
                        FeedbackValidator.validateFiles(
                                        List.of(Samples.of(FileKind.MP4)),
                                        FeedbackLimits.DEFAULT,
                                        Map.of(),
                                        noVideo)
                                .errors()
                                .get("files[0]"))
                .containsExactly("Only pictures (PNG, JPEG, WebP, GIF) can be attached.");
    }

    @Test
    void keeps_the_original_bytes_only_when_told_to() {
        AttachmentOptions keep = new AttachmentOptions(true, true, false, false, false);
        byte[] withZip = Contract.bytes("sanitize/cases/png-appended-zip.input");
        assertThat(
                        FeedbackValidator.validateFiles(
                                        List.of(withZip), FeedbackLimits.DEFAULT, Map.of(), keep)
                                .accepted()
                                .get(0)
                                .bytes())
                .isEqualTo(withZip);
    }

    @Test
    void uses_overridden_messages_and_limits() {
        ValidationOutcome outcome =
                FeedbackValidator.validate(
                        raw("abcdef", null, List.of()),
                        FeedbackLimits.DEFAULT.toBuilder().maxMessageLength(5).build(),
                        Map.of(MessageKeys.MESSAGE_TOO_LONG, "Max {maxMessageLength}, bitte."),
                        AttachmentOptions.DEFAULT);
        assertThat(outcome.errors().get("message")).containsExactly("Max 5, bitte.");
    }

    @Test
    void uses_the_contracts_address_rule_character_for_character() {
        String contract =
                new String(Contract.bytes("../docs/contract.md"), StandardCharsets.UTF_8)
                        .lines()
                        .filter(l -> l.startsWith("^[^\\u0000"))
                        .findFirst()
                        .orElseThrow();
        assertThat(FeedbackValidator.EMAIL_PATTERN.pattern()).isEqualTo(contract);
    }

    @Test
    void cleans_visitor_text_by_the_contracts_characters_not_javas() {
        // U+0085 and U+FEFF are whitespace to the contract, not to Java's strip().
        assertThat(VisitorText.trimSpace("\u0085\ufeff\u00a0 hi \u2028\u3000")).isEqualTo("hi");
        // U+180E is not in the set (Java's isWhitespace once said it was).
        assertThat(VisitorText.trimSpace("\u180ehi")).isEqualTo("\u180ehi");
        assertThat(VisitorText.stripControls("a\u0000b\u001bc\td\ne\u0085f"))
                .isEqualTo("abc\td\nef");
        assertThat(FeedbackValidator.normalisePage("/x\u202ey", 200)).isNull();
        assertThat(FeedbackValidator.normalisePage("/x\u200dy", 200)).isEqualTo("/x\u200dy");
        assertThat(FeedbackValidator.normalisePage("/a\ud83d\udc1b", 3)).isEqualTo("/a");
        assertThat(FeedbackValidator.normaliseCategory("\ufeffBug\u0085", List.of("bug", "other")))
                .isEqualTo("bug");
    }
}
