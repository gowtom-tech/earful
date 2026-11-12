using System.Text;
using Earful.Testing;

namespace Earful.Tests;

public class FileSnifferTests
{
    private static byte[] Ftyp(string brand) => [0, 0, 0, 0x18, .. "ftyp"u8, .. Encoding.ASCII.GetBytes(brand), 0, 0, 0, 0];

    [Theory]
    [InlineData(FileKind.Png)]
    [InlineData(FileKind.Jpeg)]
    [InlineData(FileKind.Gif)]
    [InlineData(FileKind.Webp)]
    [InlineData(FileKind.Webm)]
    [InlineData(FileKind.Mp4)]
    public void Recognises_each_kind(FileKind kind) => Assert.Equal(kind, FileSniffer.Sniff(SampleFiles.Create(kind)));

    [Theory]
    [InlineData("isom")]
    [InlineData("qt  ")]
    [InlineData("M4V ")]
    [InlineData("3gp5")]
    public void Treats_iso_video_brands_as_mp4(string brand) => Assert.Equal(FileKind.Mp4, FileSniffer.Sniff(Ftyp(brand)));

    [Theory]
    [InlineData("heic")]
    [InlineData("avif")]
    [InlineData("M4A ")]
    public void Refuses_iso_pictures_and_audio(string brand) => Assert.Null(FileSniffer.Sniff(Ftyp(brand)));

    [Fact]
    public void Refuses_matroska_wav_text_and_truncated_files()
    {
        Assert.Null(FileSniffer.Sniff([0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x82, 0x88, .. "matroska"u8]));
        Assert.Null(FileSniffer.Sniff([.. "RIFF"u8, 0, 0, 0, 0, .. "WAVEfmt "u8]));
        Assert.Null(FileSniffer.Sniff("<svg/>"u8));
        Assert.Null(FileSniffer.Sniff([0x89, 0x50, 0x4E]));
        Assert.Null(FileSniffer.Sniff([]));
    }
}

public class ValidationTests
{
    private const int MiB = 1024 * 1024;

    [Fact]
    public void Accepts_a_minimal_report_and_normalises_it()
    {
        var outcome = FeedbackValidator.Validate(new RawSubmission { Message = "  It broke  " });
        Assert.NotNull(outcome.Value);
        Assert.Equal(new ValidSubmission("other", "It broke", null, null, []), outcome.Value with { Files = [] });
        Assert.Empty(outcome.Errors);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void Requires_a_message(string? message)
    {
        var outcome = FeedbackValidator.Validate(new RawSubmission { Message = message });
        Assert.Equal(["Please tell us what happened."], outcome.Errors["message"]);
    }

    [Fact]
    public void Caps_the_message_after_trimming()
    {
        Assert.True(FeedbackValidator.Validate(new RawSubmission { Message = $" {new string('a', 2000)} " }).IsValid);
        Assert.Equal(["Please keep it under 2000 characters."], FeedbackValidator.Validate(new RawSubmission { Message = new string('a', 2001) }).Errors["message"]);
    }

    [Theory]
    [InlineData("a@b.co")]
    [InlineData("first.last+tag@sub.example.ie")]
    [InlineData("  spaced@example.com  ")]
    public void Accepts_addresses(string email) =>
        Assert.Equal(email.Trim(), FeedbackValidator.Validate(new RawSubmission { Message = "x", ContactEmail = email }).Value?.ContactEmail);

    [Theory]
    [InlineData("nope")]
    [InlineData("a@b")]
    [InlineData("a b@c.de")]
    [InlineData("<a@b.co>")]
    [InlineData("a@b.co, c@d.ef")]
    [InlineData("a@@b.co")]
    [InlineData("@b.co")]
    public void Refuses_addresses(string email) =>
        Assert.Equal(["That doesn't look like an email address."], FeedbackValidator.Validate(new RawSubmission { Message = "x", ContactEmail = email }).Errors["contactEmail"]);

    [Fact]
    public void Refuses_overlong_addresses() =>
        Assert.False(FeedbackValidator.Validate(new RawSubmission { Message = "x", ContactEmail = new string('a', 315) + "@b.com" }).IsValid);

    [Fact]
    public void Reports_file_errors_first_then_text_errors()
    {
        var outcome = FeedbackValidator.Validate(new RawSubmission { Message = "", ContactEmail = "bad", Files = [[1, 2, 3]] });
        Assert.Equal(["files[0]", "message", "contactEmail"], outcome.Errors.Keys);
    }

    [Theory]
    [InlineData("bug", "bug")]
    [InlineData(" IDEA ", "idea")]
    [InlineData("praise", "other")]
    [InlineData(null, "other")]
    public void Normalises_categories(string? input, string expected) => Assert.Equal(expected, FeedbackValidator.NormaliseCategory(input));

    [Theory]
    [InlineData("/pricing", "/pricing")]
    [InlineData("/search?q=secret#top", "/search")]
    [InlineData("https://evil.example/x", null)]
    [InlineData("//evil.example/x", null)]
    [InlineData("pricing", null)]
    [InlineData("", null)]
    public void Normalises_pages(string input, string? expected) => Assert.Equal(expected, FeedbackValidator.NormalisePage(input));

    [Fact]
    public void Accepts_three_files_typed_by_bytes()
    {
        var (accepted, errors) = FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Jpeg), SampleFiles.Create(FileKind.Webm)]);
        Assert.Empty(errors);
        Assert.Equal(["image/png", "image/jpeg", "video/webm"], accepted.Select(f => f.ContentType));
        Assert.Equal(["png", "jpg", "webm"], accepted.Select(f => f.Extension));
    }

    [Fact]
    public void Refuses_all_files_when_one_is_refused()
    {
        var (accepted, errors) = FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Png), "<svg/>"u8.ToArray(), []]);
        Assert.Empty(accepted);
        Assert.Equal(["Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached."], errors["files[1]"]);
        Assert.Equal(["That file is empty."], errors["files[2]"]);
    }

    [Fact]
    public void Enforces_count_size_video_and_total_limits()
    {
        var png = SampleFiles.Create(FileKind.Png);
        Assert.Equal(["Please attach at most 3 files."], FeedbackValidator.ValidateFiles([png, png, png, png]).Errors["files"]);
        Assert.Empty(FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Png, 3 * MiB)]).Errors);
        Assert.Equal(["Pictures can be up to 3 MB."], FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Png, 3 * MiB + 1)]).Errors["files[0]"]);
        Assert.Equal(["Videos can be up to 8 MB."], FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Mp4, 8 * MiB + 1)]).Errors["files[0]"]);
        Assert.Equal(["Only one video per report."], FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Webm), SampleFiles.Create(FileKind.Mp4)]).Errors["files[1]"]);
        Assert.Equal(["Attachments can be up to 9.5 MB in total."],
            FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Mp4, 7 * MiB), SampleFiles.Create(FileKind.Png, 3 * MiB)]).Errors["files"]);
    }

    [Fact]
    public void Uses_overridden_messages_and_limits()
    {
        var outcome = FeedbackValidator.Validate(
            new RawSubmission { Message = "abcdef" },
            FeedbackLimits.Default with { MaxMessageLength = 5 },
            new Dictionary<string, string> { [MessageKeys.MessageTooLong] = "Max {maxMessageLength}, bitte." });
        Assert.Equal(["Max 5, bitte."], outcome.Errors["message"]);
    }
}


public class TrimSpaceAndStripControlsTests
{
    [Theory]
    [InlineData("hello", "hello")]
    [InlineData(" hello ", "hello")]
    [InlineData("\t\n\r\u000B\u000Chello\u000B\u000C\r\n\t", "hello")]
    [InlineData("\u0085\u00A0\u1680hello\u2000\u200A", "hello")]
    [InlineData("\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF", "")]
    [InlineData("", "")]
    [InlineData(null, null)]
    public void TrimSpace_removes_contract_whitespace(string? input, string? expected) =>
        Assert.Equal(expected, FeedbackValidator.TrimSpace(input));

    [Theory]
    [InlineData("hello", "hello")]
    [InlineData("a\u0000b", "ab")]
    [InlineData("\u0007b\u001Fc", "bc")]
    [InlineData("\u0009\n\r", "\u0009\n\r")] // tab, LF, CR stay
    public void StripControls_removes_contract_control_chars(string input, string expected) =>
        Assert.Equal(expected, FeedbackValidator.StripControls(input));

    [Fact]
    public void StripControls_removes_U007F_to_U009F()
    {
        var input = "a" + (char)0x7F + "b" + (char)0x9F + "c";
        Assert.Equal("abc", FeedbackValidator.StripControls(input));
    }

    [Fact]
    public void StripControls_only_removes_contract_range()
    {
        // U+000A (LF), U+000D (CR), U+000B (VT), U+000C (FF) should NOT be removed
        // but U+000B, U+000C ARE in the removal list
        Assert.Equal("ab", FeedbackValidator.StripControls("a\u000Bb"));
        Assert.Equal("ab", FeedbackValidator.StripControls("a\u000Cb"));
    }

    [Fact]
    public void NormalisePage_drops_refused_characters()
    {
        // U+0000-U+001F
        Assert.Null(FeedbackValidator.NormalisePage("/a\nb"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\rb"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u0000"));
        // U+007F-U+009F
        Assert.Null(FeedbackValidator.NormalisePage("/a\u007Fb"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u0085b"));
        // U+200E, U+200F
        Assert.Null(FeedbackValidator.NormalisePage("/a\u200Eb"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u200Fb"));
        // U+2028-U+202E (line/paragraph separators, bidi overrides)
        Assert.Null(FeedbackValidator.NormalisePage("/a\u2028b"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u2029b"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u202Ab"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u202Bb"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u202Cb"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u202Db"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u202Eb"));
        // U+2066-U+2069 (bidi isolates)
        Assert.Null(FeedbackValidator.NormalisePage("/a\u2066b"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u2067b"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u2068b"));
        Assert.Null(FeedbackValidator.NormalisePage("/a\u2069b"));
    }

    [Fact]
    public void NormalisePage_cut_avoids_surrogate_split()
    {
        // U+1F600 is a supplementary char (surrogate pair: high U+D83D, low U+DE00)
        // 200-char limit, emoji at position 199 means high surrogate is at 198
        var page = "/" + new string('p', 197) + new string(new char[] { '\uD83D', '\uDE00' });
        var result = FeedbackValidator.NormalisePage(page, 200);
        // Should cut one extra to avoid splitting the surrogate pair
        Assert.NotNull(result);
        Assert.False(char.IsHighSurrogate(result[result.Length - 1]));
    }

    [Fact]
    public void NormalisePage_trim_space()
    {
        var space = "\t\n\u000B\u000C\r \u0085 \u00A0 \u1680 \u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A \u2028\u2029 \u202F \u205F \u3000 \uFEFF";
        Assert.Equal("/a", FeedbackValidator.NormalisePage($" {space}/a{space} "));
    }

    [Fact]
    public void NormaliseCategory_uses_trim_space()
    {
        var space = "\u0085\u00A0\uFEFF";
        Assert.Equal("bug", FeedbackValidator.NormaliseCategory($" {space}BUG{space} "));
        Assert.Equal("other", FeedbackValidator.NormaliseCategory(space));
    }

    [Fact]
    public void Validate_message_uses_strip_controls_then_trim_space()
    {
        // Control chars removed, then trimmed
        var outcome = FeedbackValidator.Validate(new RawSubmission
        {
            Message = "\u0000hello\u007Fworld\u009F"
        });
        Assert.NotNull(outcome.Value);
        Assert.Equal("helloworld", outcome.Value.Message);

        // Only control chars => empty after stripping => required error
        var outcome2 = FeedbackValidator.Validate(new RawSubmission
        {
            Message = "\u0000\u0007\u001b\u0085\u009f"
        });
        Assert.Equal(["message"], outcome2.Errors.Keys);
    }

    [Fact]
    public void Validate_email_uses_trim_space_not_isnullorwhitespace()
    {
        // Whitespace-only email should be treated as empty (not provided)
        var outcome = FeedbackValidator.Validate(new RawSubmission
        {
            Message = "x",
            ContactEmail = "\u0085\u00A0\uFEFF"
        });
        Assert.NotNull(outcome.Value);
        Assert.Null(outcome.Value.ContactEmail);
        Assert.Empty(outcome.Errors);
    }
}
