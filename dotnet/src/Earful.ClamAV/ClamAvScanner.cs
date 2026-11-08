using System.Buffers.Binary;
using System.Diagnostics.CodeAnalysis;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;

namespace Earful.ClamAV;

/// <summary>Where clamd listens, and how long to wait for it.</summary>
public sealed class ClamAvOptions
{
    /// <summary>clamd's host. Default "127.0.0.1".</summary>
    public string Host { get; set; } = "127.0.0.1";

    /// <summary>clamd's TCP port. Default 3310.</summary>
    public int Port { get; set; } = 3310;

    /// <summary>Time limit for one scan, connecting included. Default 30 s.</summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Bytes per INSTREAM chunk. Default 64 KiB.</summary>
    public int ChunkSize { get; set; } = 64 * 1024;
}

/// <summary>
/// Scans attachments with ClamAV's clamd, streaming each file over TCP (<c>zINSTREAM</c>); nothing is
/// written to disk. Pair it with Earful's fail-closed default: an infected file, an unreachable clamd
/// or a timeout all withhold the file. Run clamd next to your app (the <c>clamav/clamav-debian</c>
/// image listens on 3310) and keep its signatures updated.
/// </summary>
[Experimental(EarfulDiagnostics.ExperimentalAttachments)]
public sealed partial class ClamAvScanner : IFileScanner
{
    private readonly ClamAvOptions _options;

    /// <summary>Creates the scanner.</summary>
    public ClamAvScanner(ClamAvOptions? options = null) => _options = options ?? new ClamAvOptions();

    /// <inheritdoc />
    public string Name => "clamav";

    /// <summary>
    /// clamd's answer to one INSTREAM, as a verdict: "stream: OK" is clean, "stream: &lt;name&gt; FOUND" is
    /// infected, anything else (size limit exceeded, "... ERROR", garbage) is an error.
    /// </summary>
    public static ScanVerdict ParseReply(string reply)
    {
        ArgumentNullException.ThrowIfNull(reply);
        var text = reply.TrimEnd('\0').Trim();
        if (Ok().IsMatch(text))
            return ScanVerdict.Clean;
        var found = Found().Match(text);
        if (found.Success)
            return new ScanVerdict(ScanStatus.Infected, found.Groups[1].Value);
        return new ScanVerdict(ScanStatus.Error, text.Length > 0 ? text : "empty reply from clamd");
    }

    /// <summary>Scans one file. Never throws for clamd problems: they are <see cref="ScanStatus.Error"/>.</summary>
    public async Task<ScanVerdict> ScanAsync(AcceptedFile file, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(file);
        return await ScanAsync(file.Bytes, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Scans raw bytes (for example the EICAR test file).</summary>
    public async Task<ScanVerdict> ScanAsync(byte[] bytes, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(bytes);
        try
        {
            var reply = await ExchangeAsync(async (stream, ct) =>
            {
                await stream.WriteAsync("zINSTREAM\0"u8.ToArray(), ct).ConfigureAwait(false);
                var length = new byte[4];
                for (var at = 0; at < bytes.Length; at += _options.ChunkSize)
                {
                    var count = Math.Min(_options.ChunkSize, bytes.Length - at);
                    BinaryPrimitives.WriteUInt32BigEndian(length, (uint)count);
                    await stream.WriteAsync(length, ct).ConfigureAwait(false);
                    await stream.WriteAsync(bytes.AsMemory(at, count), ct).ConfigureAwait(false);
                }

                await stream.WriteAsync(new byte[4], ct).ConfigureAwait(false); // a zero-length chunk ends the stream
            }, cancellationToken).ConfigureAwait(false);
            return ParseReply(reply);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            return new ScanVerdict(ScanStatus.Error, ex.Message);
        }
    }

    /// <summary>Whether clamd answers PING, for health checks.</summary>
    public async Task<bool> PingAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            var reply = await ExchangeAsync((stream, ct) => stream.WriteAsync("zPING\0"u8.ToArray(), ct).AsTask(), cancellationToken).ConfigureAwait(false);
            return reply.TrimEnd('\0') == "PONG";
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !cancellationToken.IsCancellationRequested)
        {
            return false;
        }
    }

    private async Task<string> ExchangeAsync(Func<NetworkStream, CancellationToken, Task> send, CancellationToken cancellationToken)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(_options.Timeout);
        try
        {
            using var client = new TcpClient();
            await client.ConnectAsync(_options.Host, _options.Port, timeout.Token).ConfigureAwait(false);
            var stream = client.GetStream();
            await send(stream, timeout.Token).ConfigureAwait(false);
            var reply = new MemoryStream();
            var buffer = new byte[256];
            while (true)
            {
                var read = await stream.ReadAsync(buffer, timeout.Token).ConfigureAwait(false);
                if (read == 0)
                    break;
                reply.Write(buffer, 0, read);
                if (Array.IndexOf(buffer, (byte)0, 0, read) >= 0)
                    break;
            }

            if (reply.Length == 0)
                throw new IOException("clamd closed the connection without answering");
            return Encoding.UTF8.GetString(reply.ToArray());
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new TimeoutException($"clamd did not answer within {_options.Timeout.TotalMilliseconds:0} ms");
        }
    }

    [GeneratedRegex(@"^(stream|\d+): OK$")]
    private static partial Regex Ok();

    [GeneratedRegex(@"^(?:stream|\d+): (.+) FOUND$")]
    private static partial Regex Found();
}

/// <summary>Registers the ClamAV scanner.</summary>
public static class ClamAvEarfulBuilderExtensions
{
    /// <summary>Scans every attachment with clamd; infected or unscannable files are withheld.</summary>
    [Experimental(EarfulDiagnostics.ExperimentalAttachments)]
    public static EarfulBuilder UseClamAvScanner(this EarfulBuilder builder, Action<ClamAvOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        var options = new ClamAvOptions();
        configure?.Invoke(options);
        return builder.UseFileScanner(_ => new ClamAvScanner(options));
    }
}
