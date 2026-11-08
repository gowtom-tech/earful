using Earful.ClamAV;
using Earful.Testing;

namespace Earful.IntegrationTests;

public class ClamAvScannerTests
{
    // The EICAR anti-virus test file: harmless, and detected by every scanner on purpose.
    private static readonly byte[] Eicar = System.Text.Encoding.ASCII.GetBytes(@"X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");

    private static ClamAvScanner Scanner(int? port = null) =>
        new(new ClamAvOptions { Host = Services.ClamAvHost, Port = port ?? Services.ClamAvPort, Timeout = TimeSpan.FromSeconds(20) });

    [Fact]
    public async Task Answers_ping() => Assert.True(await Scanner().PingAsync(TestContext.Current.CancellationToken));

    [Fact]
    public async Task Finds_eicar()
    {
        var verdict = await Scanner().ScanAsync(Eicar, TestContext.Current.CancellationToken);
        Assert.Equal(ScanStatus.Infected, verdict.Status);
        Assert.Contains("eicar", verdict.Detail, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Passes_a_clean_picture() =>
        Assert.Equal(ScanVerdict.Clean, await Scanner().ScanAsync(SampleFiles.Create(FileKind.Png, 70_000), TestContext.Current.CancellationToken));

    [Fact]
    public async Task Withholds_files_fail_closed_when_clamd_cannot_be_reached()
    {
        var store = new MemoryFeedbackStore();
        var files = new MemoryFileStore();
        var notifier = new RecordingNotifier();
        var options = new FeedbackServiceOptions();
        options.Attachments.ScanTimeout = TimeSpan.FromSeconds(5);
        var service = new FeedbackService(store, [notifier], InlineDispatcher.Instance, options, files, null, null, [], Scanner(port: 1));
        var result = await service.SubmitAsync(new RawSubmission { Message = "x", Files = [SampleFiles.Create(FileKind.Png)] }, cancellationToken: TestContext.Current.CancellationToken);
        Assert.IsType<SubmitResult.Accepted>(result);
        Assert.Empty(files.Files);
        Assert.Equal("1 file withheld (failed scan)", Assert.Single(notifier.Notifications).FilesNote);
    }
}
