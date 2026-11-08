using System.Net;
using System.Net.Sockets;
using Earful.ClamAV;

namespace Earful.Tests;

public class ClamAvTests
{
    [Theory]
    [InlineData("stream: OK\0", ScanStatus.Clean, null)]
    [InlineData("stream: Win.Test.EICAR_HDB-1 FOUND\0", ScanStatus.Infected, "Win.Test.EICAR_HDB-1")]
    [InlineData("1: Eicar-Signature FOUND", ScanStatus.Infected, "Eicar-Signature")]
    [InlineData("INSTREAM size limit exceeded. ERROR\0", ScanStatus.Error, "INSTREAM size limit exceeded. ERROR")]
    [InlineData("", ScanStatus.Error, "empty reply from clamd")]
    public void Parses_replies(string reply, ScanStatus status, string? detail) =>
        Assert.Equal(new ScanVerdict(status, detail), ClamAvScanner.ParseReply(reply));

    /// <summary>A fake clamd: records the INSTREAM, answers <paramref name="reply"/> (or never).</summary>
    private static (TcpListener Listener, Task<byte[]> Received) FakeClamd(string? reply)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var received = Task.Run(async () =>
        {
            using var client = await listener.AcceptTcpClientAsync();
            var stream = client.GetStream();
            var all = new MemoryStream();
            var buffer = new byte[1024];
            while (true)
            {
                var read = await stream.ReadAsync(buffer);
                if (read == 0)
                    break;
                all.Write(buffer, 0, read);
                var bytes = all.ToArray();
                if (bytes.Length >= 14 && bytes.AsSpan(bytes.Length - 4).SequenceEqual(new byte[4]))
                {
                    if (reply is null)
                        await Task.Delay(TimeSpan.FromSeconds(3)); // never answer within the scanner's timeout
                    else
                        await stream.WriteAsync(System.Text.Encoding.ASCII.GetBytes(reply));
                    break;
                }
            }

            return all.ToArray();
        });
        return (listener, received);
    }

    [Fact]
    public async Task Streams_length_prefixed_chunks_ending_with_a_zero_chunk()
    {
        var (listener, received) = FakeClamd("stream: OK\0");
        using (listener)
        {
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            var scanner = new ClamAvScanner(new ClamAvOptions { Port = port, ChunkSize = 4 });
            Assert.Equal(ScanVerdict.Clean, await scanner.ScanAsync([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], TestContext.Current.CancellationToken));
            var sent = await received;
            Assert.Equal("zINSTREAM\0", System.Text.Encoding.ASCII.GetString(sent, 0, 10));
            Assert.Equal(new byte[] { 0, 0, 0, 4, 0, 1, 2, 3, 0, 0, 0, 4, 4, 5, 6, 7, 0, 0, 0, 2, 8, 9, 0, 0, 0, 0 }, sent[10..]);
        }
    }

    [Fact]
    public async Task An_unreachable_clamd_is_an_error_not_an_exception()
    {
        var verdict = await new ClamAvScanner(new ClamAvOptions { Port = 1, Timeout = TimeSpan.FromSeconds(2) }).ScanAsync([1, 2, 3], TestContext.Current.CancellationToken);
        Assert.Equal(ScanStatus.Error, verdict.Status);
    }

    [Fact]
    public async Task Times_out()
    {
        var (listener, _) = FakeClamd(null);
        using (listener)
        {
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            var verdict = await new ClamAvScanner(new ClamAvOptions { Port = port, Timeout = TimeSpan.FromMilliseconds(200) }).ScanAsync([1, 2, 3], TestContext.Current.CancellationToken);
            Assert.Equal(new ScanVerdict(ScanStatus.Error, "clamd did not answer within 200 ms"), verdict);
        }
    }
}
