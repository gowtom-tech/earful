using Earful.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Earful.Tests;

/// <summary>The attachment pipeline: the same behaviour as packages/core/test/attachments.test.ts.</summary>
public class AttachmentTests
{
    private readonly MemoryFeedbackStore _store = new();
    private readonly MemoryFileStore _files = new();
    private readonly RecordingNotifier _notifier = new();
    private readonly RecordingLogger _logger = new();

    private static byte[] Case(string name)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "contract", "sanitize", "cases")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return File.ReadAllBytes(Path.Combine(dir.FullName, "contract", "sanitize", "cases", $"{name}.input"));
    }

    private FeedbackService Service(Action<AttachmentOptions>? configure = null, IEnumerable<IFileSanitizer>? sanitizers = null, IFileScanner? scanner = null, FeedbackLimits? limits = null)
    {
        var options = new FeedbackServiceOptions { Limits = limits ?? FeedbackLimits.Default };
        configure?.Invoke(options.Attachments);
        return new FeedbackService(_store, [_notifier], InlineDispatcher.Instance, options, _files, null, _logger, sanitizers ?? [], scanner);
    }

    private async Task<FeedbackReport> SubmitAsync(FeedbackService service, params byte[][] files)
    {
        var result = await service.SubmitAsync(new RawSubmission { Message = "look", Files = files }, cancellationToken: TestContext.Current.CancellationToken);
        return _store.Reports[Assert.IsType<SubmitResult.Accepted>(result).Id];
    }

    [Fact]
    public async Task Stores_the_sanitized_bytes_not_the_uploaded_ones()
    {
        var gps = Case("jpeg-exif-gps");
        var polyglot = Case("png-appended-zip");
        await SubmitAsync(Service(), gps, polyglot);
        var stored = _files.Files.OrderBy(f => f.Key, StringComparer.Ordinal).Select(f => f.Value.Bytes).ToList();
        Assert.True(stored[0].Length < gps.Length);
        Assert.DoesNotContain("Phone", System.Text.Encoding.Latin1.GetString(stored[0]), StringComparison.Ordinal);
        Assert.Equal(Case("png-clean"), stored[1]);
        Assert.Equal(stored.Select(s => s.Length), _notifier.Notifications.Single().Files.Select(f => f.Bytes.Length));
    }

    [Fact]
    public void Refuses_damaged_files_and_header_bombs_keyed_by_position()
    {
        var (_, errors) = FeedbackValidator.ValidateFiles(
            [Case("png-truncated"), Case("gif-header-bomb"), Case("gif-too-many-frames")]);
        Assert.Equal(["That file is damaged or incomplete."], errors["files[0]"]);
        Assert.Equal(["Pictures and videos can be up to 10000 pixels on a side and 40 megapixels."], errors["files[1]"]);
        Assert.Equal(["Animations can have up to 1000 frames."], errors["files[2]"]);
    }

    [Fact]
    public void Refuses_videos_when_AllowVideo_is_false()
    {
        var (_, errors) = FeedbackValidator.ValidateFiles([SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Webm)], attachments: new AttachmentOptions { AllowVideo = false });
        Assert.Equal(["Only pictures (PNG, JPEG, WebP, GIF) can be attached."], Assert.Single(errors).Value);
    }

    [Fact]
    public void Dangerous_settings_keep_originals_or_skip_limits_as_named()
    {
        var polyglot = Case("png-appended-zip");
        Assert.Same(polyglot, FeedbackValidator.ValidateFiles([polyglot], attachments: new AttachmentOptions { DangerouslyKeepOriginalFiles = true }).Accepted[0].Bytes);
        Assert.NotEmpty(FeedbackValidator.ValidateFiles([Case("png-header-bomb")], attachments: new AttachmentOptions { DangerouslyKeepOriginalFiles = true }).Errors);
        Assert.Empty(FeedbackValidator.ValidateFiles([Case("png-header-bomb")], attachments: new AttachmentOptions { DangerouslySkipDimensionLimits = true }).Errors);
    }

    [Fact]
    public async Task Sanitizers_run_in_order_with_the_limits()
    {
        var seen = new List<string>();
        var limits = FeedbackLimits.Default with { MaxPixels = 1234 };
        await SubmitAsync(Service(sanitizers: [new Tracking("a", seen), new Tracking("b", seen)], limits: limits), SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Gif));
        Assert.Equal(["a:0:1234", "b:0:1234", "a:1:1234", "b:1:1234"], seen);
        Assert.Equal(2, _files.Files.Count);
    }

    [Fact]
    public async Task A_failing_sanitizer_withholds_that_file_only()
    {
        var report = await SubmitAsync(Service(sanitizers: [new FailOn(FileKind.Gif)]), SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Gif));
        Assert.Equal([$"{report.Id}/1.png"], report.Files.Select(f => f.Key));
        Assert.Single(_files.Files);
        var ping = _notifier.Notifications.Single();
        Assert.Equal(["1.png"], ping.Files.Select(f => f.Name));
        Assert.Equal("1 picture; 1 file withheld (could not be sanitized)", ping.FilesNote);
        Assert.Contains(_logger.Lines, l => l.Level == LogLevel.Error && l.Message.Contains("sanitizer \"fail\" failed", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_sanitizer_returning_another_kind_withholds_the_file()
    {
        await SubmitAsync(Service(sanitizers: [new Swap()]), SampleFiles.Create(FileKind.Png));
        Assert.Equal("1 file withheld (could not be sanitized)", _notifier.Notifications.Single().FilesNote);
    }

    [Fact]
    public async Task The_scanner_sees_what_will_be_stored()
    {
        var scanner = new FixedScanner(ScanVerdict.Clean);
        await SubmitAsync(Service(scanner: scanner), Case("png-appended-zip"));
        Assert.Equal(Case("png-clean"), Assert.Single(scanner.Scanned).Bytes);
        Assert.Single(_files.Files);
    }

    public static TheoryData<string> Failures() => ["infected", "error", "throw"];

    [Theory]
    [MemberData(nameof(Failures))]
    public async Task Fail_closed_not_stored_not_forwarded_report_kept(string failure)
    {
        var scanner = failure switch
        {
            "infected" => new FixedScanner(new ScanVerdict(ScanStatus.Infected, "Eicar-Test-Signature")),
            "error" => new FixedScanner(new ScanVerdict(ScanStatus.Error, "clamd down")),
            _ => new FixedScanner(new InvalidOperationException("ECONNREFUSED")),
        };
        var report = await SubmitAsync(Service(scanner: scanner), SampleFiles.Create(FileKind.Png));
        Assert.Equal("look", report.Message);
        Assert.Empty(report.Files);
        Assert.Empty(_files.Files);
        var ping = _notifier.Notifications.Single();
        Assert.Empty(ping.Files);
        Assert.Equal("1 file withheld (failed scan)", ping.FilesNote);
        Assert.Contains(_logger.Lines, l => l.Level == LogLevel.Error);
    }

    [Fact]
    public async Task Fail_open_keeps_files_on_scan_errors_but_never_infected_ones()
    {
        await SubmitAsync(Service(o => o.DangerouslyFailOpenOnScanError = true, scanner: new FixedScanner(new TimeoutException())), SampleFiles.Create(FileKind.Png));
        Assert.Single(_files.Files);
        Assert.Equal("1 picture", _notifier.Notifications.Single().FilesNote);

        _files.Files.Clear();
        _notifier.Notifications.Clear();
        await SubmitAsync(Service(o => o.DangerouslyFailOpenOnScanError = true, scanner: new FixedScanner(new ScanVerdict(ScanStatus.Infected))),
            SampleFiles.Create(FileKind.Png), SampleFiles.Create(FileKind.Png));
        Assert.Empty(_files.Files);
        Assert.Equal("2 files withheld (failed scan)", _notifier.Notifications.Single().FilesNote);
    }

    public static TheoryData<string, string> Dangers() => new()
    {
        { "keep", AttachmentWarnings.KeepOriginalFiles },
        { "skip", AttachmentWarnings.SkipDimensionLimits },
        { "failopen", AttachmentWarnings.FailOpenOnScanError },
        { "metadata", AttachmentWarnings.AllowMetadataTracks },
    };

    [Theory]
    [MemberData(nameof(Dangers))]
    public void Each_dangerous_setting_logs_an_error_at_startup(string setting, string warning)
    {
        _ = Service(o =>
        {
            o.DangerouslyKeepOriginalFiles = setting == "keep";
            o.DangerouslySkipDimensionLimits = setting == "skip";
            o.DangerouslyFailOpenOnScanError = setting == "failopen";
            o.DangerouslyAllowMetadataTracks = setting == "metadata";
        }, scanner: setting == "failopen" ? new FixedScanner(ScanVerdict.Clean) : null);
        var error = Assert.Single(_logger.Lines, l => l.Level == LogLevel.Error);
        Assert.Equal(warning, error.Message);
        Assert.Contains("DANGER", warning, StringComparison.Ordinal);
        Assert.Contains("docs/attachment-security.md", warning, StringComparison.Ordinal);
    }

    [Fact]
    public void Nothing_is_logged_at_error_level_by_default()
    {
        _ = Service();
        Assert.DoesNotContain(_logger.Lines, l => l.Level >= LogLevel.Error);
    }

    [Fact]
    public void Warnings_equal_the_TypeScript_ones()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "packages", "core", "src", "attachments.ts")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        var ts = File.ReadAllText(Path.Combine(dir.FullName, "packages", "core", "src", "attachments.ts"));
        foreach (var warning in new[] { AttachmentWarnings.KeepOriginalFiles, AttachmentWarnings.SkipDimensionLimits, AttachmentWarnings.FailOpenOnScanError, AttachmentWarnings.AllowMetadataTracks })
            Assert.Contains(warning, ts.Replace("\n", " ", StringComparison.Ordinal), StringComparison.Ordinal);
    }

    [Fact]
    public void Refuses_combinations_that_make_no_sense()
    {
        Assert.Contains("would never run", Assert.Throws<InvalidOperationException>(() => Service(o => o.DangerouslyKeepOriginalFiles = true, sanitizers: [new Tracking("a", [])])).Message, StringComparison.Ordinal);
        Assert.Contains("decompression bombs", Assert.Throws<InvalidOperationException>(() => Service(o => o.DangerouslySkipDimensionLimits = true, sanitizers: [new Tracking("a", [])])).Message, StringComparison.Ordinal);
        Assert.Contains("needs a scanner", Assert.Throws<InvalidOperationException>(() => Service(o => o.DangerouslyFailOpenOnScanError = true)).Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Dependency_injection_registers_sanitizers_and_the_scanner()
    {
        var seen = new List<string>();
        var services = new ServiceCollection();
        services.AddEarful()
            .AddStore(_ => _store)
            .AddFileStore(_ => _files)
            .AddNotifier(_ => _notifier)
            .UseDispatcher(InlineDispatcher.Instance)
            .AddFileSanitizer(_ => new Tracking("di", seen))
            .UseFileScanner(_ => new FixedScanner(new ScanVerdict(ScanStatus.Infected)));
        await using var provider = services.BuildServiceProvider();
        await SubmitAsync(provider.GetRequiredService<FeedbackService>(), SampleFiles.Create(FileKind.Png));
        Assert.Equal(["di:0:40000000"], seen);
        Assert.Equal("1 file withheld (failed scan)", _notifier.Notifications.Single().FilesNote);
    }

    [Fact]
    public void AttachmentHeaders_serve_a_stored_file_as_a_download_of_its_own_type()
    {
        var headers = AttachmentHeaders.For(new StoredFile("3f2b/1.png", "image/png", 42));
        Assert.Equal("image/png", headers["Content-Type"]);
        Assert.Equal("42", headers["Content-Length"]);
        Assert.Equal("attachment; filename=\"1.png\"", headers["Content-Disposition"]);
        Assert.Equal("nosniff", headers["X-Content-Type-Options"]);
        Assert.Equal("default-src 'none'; sandbox", headers["Content-Security-Policy"]);
        Assert.Equal("private, no-store", headers["Cache-Control"]);
        Assert.Equal("attachment; filename=\"evil.png\"", AttachmentHeaders.For(new StoredFile("a/\"evil\r\n.png", "image/png", 1))["Content-Disposition"]);
    }

    private sealed class Tracking(string name, List<string> seen) : IFileSanitizer
    {
        public string Name => name;

        public Task<AcceptedFile> SanitizeAsync(AcceptedFile file, SanitizeContext context, CancellationToken cancellationToken = default)
        {
            seen.Add($"{name}:{file.Index}:{context.Limits.MaxPixels}");
            return Task.FromResult(file with { Bytes = [.. file.Bytes] });
        }
    }

    private sealed class FailOn(FileKind kind) : IFileSanitizer
    {
        public string Name => "fail";

        public Task<AcceptedFile> SanitizeAsync(AcceptedFile file, SanitizeContext context, CancellationToken cancellationToken = default) =>
            file.Kind == kind ? throw new InvalidOperationException("cannot decode") : Task.FromResult(file);
    }

    private sealed class Swap : IFileSanitizer
    {
        public string Name => "swap";

        public Task<AcceptedFile> SanitizeAsync(AcceptedFile file, SanitizeContext context, CancellationToken cancellationToken = default) =>
            Task.FromResult(file with { Bytes = SampleFiles.Create(FileKind.Gif) });
    }

    private sealed class RecordingLogger : ILogger<FeedbackService>
    {
        public List<(LogLevel Level, string Message)> Lines { get; } = [];

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            Lines.Add((logLevel, formatter(state, exception)));
    }
}
