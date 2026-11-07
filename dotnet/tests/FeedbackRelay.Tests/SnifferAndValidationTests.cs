using System.Text;
using FeedbackRelay.Testing;

namespace FeedbackRelay.Tests;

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
