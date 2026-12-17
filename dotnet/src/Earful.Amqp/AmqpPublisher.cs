using System.Diagnostics.CodeAnalysis;
using Amqp;
using Amqp.Framing;
using Amqp.Sasl;

namespace Earful.Amqp;

/// <summary>Settings of <see cref="AmqpPublisher"/>. Set <see cref="Url"/> or <see cref="ServiceBusConnectionString"/>.</summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public sealed class AmqpPublisherOptions
{
    /// <summary><c>amqp://user:password@host:5672</c> or <c>amqps://...</c>: SASL PLAIN with a user and password, ANONYMOUS without.</summary>
    public Uri? Url { get; set; }

    /// <summary>
    /// Azure Service Bus: <c>Endpoint=sb://...;SharedAccessKeyName=...;SharedAccessKey=...</c> (the
    /// emulator's adds <c>UseDevelopmentEmulator=true</c>). Signs in with a CBS SAS token per entity.
    /// </summary>
    public string? ServiceBusConnectionString { get; set; }

    /// <summary>A queue or topic; <c>{category}</c> and <c>{type}</c> are filled per event (<see cref="AmqpMessages.ResolveAddress"/>).</summary>
    public string Address { get; set; } = "";

    /// <summary>Deliveries are recorded under this name; keep it stable. Default "amqp".</summary>
    public string Name { get; set; } = "amqp";

    /// <summary>Carry the reply email. Default false (docs/events.md#privacy).</summary>
    public bool IncludeContactEmail { get; set; }

    /// <summary>Per-send time limit, connecting included. Default 10 s.</summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>How long each Service Bus SAS token lasts. Default 1 hour.</summary>
    public TimeSpan TokenLifetime { get; set; } = TimeSpan.FromHours(1);
}

/// <summary>
/// Publishes each event as a durable AMQP 1.0 message and waits for the broker to accept it
/// (settled). A rejection, a lost connection or a timeout throws, so the relay retries. One
/// connection is opened on first use and opened again after any failure. The same behaviour as
/// the TypeScript <c>@earful-dev/amqp</c>.
/// </summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public sealed class AmqpPublisher : IEventPublisher, IAsyncDisposable, IDisposable
{
    private readonly AmqpPublisherOptions _options;
    private readonly TimeProvider _time;
    private readonly ServiceBusSettings? _serviceBus;
    private readonly Address _address;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private Channel? _channel;

    /// <summary>Creates the publisher; it connects on first use.</summary>
    public AmqpPublisher(AmqpPublisherOptions options, TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (string.IsNullOrEmpty(options.Address))
            throw new ArgumentException("An AMQP publisher needs an address (a queue or topic).", nameof(options));
        if ((options.Url is null) == string.IsNullOrEmpty(options.ServiceBusConnectionString))
            throw new ArgumentException("Give an AMQP publisher either Url or ServiceBusConnectionString.", nameof(options));
        _options = options;
        _time = timeProvider ?? TimeProvider.System;
        if (options.ServiceBusConnectionString is { Length: > 0 } connectionString)
            _serviceBus = ServiceBusSettings.Parse(connectionString);
        _address = BuildAddress(options);
    }

    private static Address BuildAddress(AmqpPublisherOptions options)
    {
        if (options.ServiceBusConnectionString is { Length: > 0 } connectionString)
            return BuildServiceBusAddress(connectionString);
        return BuildUrlAddress(options.Url!);
    }

    private static Address BuildServiceBusAddress(string connectionString)
    {
        var settings = ServiceBusSettings.Parse(connectionString);
        var tls = !settings.Emulator;
        return new Address(settings.Host, settings.Port ?? (tls ? 5671 : 5672), null, null, "/", tls ? "AMQPS" : "AMQP");
    }

    private static Address BuildUrlAddress(Uri url)
    {
        if (!url.IsAbsoluteUri || (url.Scheme != "amqp" && url.Scheme != "amqps"))
            throw new ArgumentException("The AMQP url must start with amqp:// or amqps://.", nameof(url));
        var tls = url.Scheme == "amqps";
        var userInfo = url.UserInfo.Split(':', 2);
        var user = userInfo[0].Length > 0 ? Uri.UnescapeDataString(userInfo[0]) : null;
        var password = user is not null && userInfo.Length > 1 ? Uri.UnescapeDataString(userInfo[1]) : null;
        return new Address(url.Host, url.IsDefaultPort || url.Port <= 0 ? (tls ? 5671 : 5672) : url.Port, user, password, "/", tls ? "AMQPS" : "AMQP");
    }

    /// <inheritdoc />
    public string Name => _options.Name;

    /// <inheritdoc />
    public bool IncludeContactEmail => _options.IncludeContactEmail;

    /// <inheritdoc />
    public async Task PublishAsync(OutboxEvent outboxEvent, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(outboxEvent);
        var address = AmqpMessages.ResolveAddress(_options.Address, outboxEvent);
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_channel is { Broken: true })
            {
                _ = _channel.CloseAsync();
                _channel = null;
            }

            var channel = _channel ??= new Channel();
            using var abandoned = new CancellationTokenSource();
            var work = SendAsync(channel, address, AmqpMessages.ToMessage(outboxEvent), abandoned.Token);
            try
            {
                await work.WaitAsync(_options.Timeout, _time, cancellationToken).ConfigureAwait(false);
            }
            catch
            {
                // Whatever went wrong (refused, lost, timed out), start afresh next time. Work given up
                // on may still be running: it only ever touches its own channel, never sends once
                // abandoned, and closes the channel when it ends.
                await abandoned.CancelAsync().ConfigureAwait(false);
                _channel = null;
                _ = work.ContinueWith(_ => channel.CloseAsync(), CancellationToken.None, TaskContinuationOptions.None, TaskScheduler.Default).Unwrap();
                throw;
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task SendAsync(Channel channel, string address, Message message, CancellationToken abandoned)
    {
        var session = await OpenAsync(channel).ConfigureAwait(false);
        abandoned.ThrowIfCancellationRequested();
        if (_serviceBus is not null)
            await AuthoriseAsync(channel, session, address).ConfigureAwait(false);
        abandoned.ThrowIfCancellationRequested();
        if (!channel.Senders.TryGetValue(address, out var sender) || sender.IsClosed)
        {
            sender = new SenderLink(session, "earful-" + Guid.NewGuid().ToString("N"), address);
            channel.Senders[address] = sender;
        }

        // A message sent after the relay gave up on it would arrive as a duplicate of the retry.
        abandoned.ThrowIfCancellationRequested();

        // Settled: completes only when the broker accepts the message; a rejection or release throws.
        await sender.SendAsync(message).ConfigureAwait(false);
    }

    private async Task<Session> OpenAsync(Channel channel)
    {
        if (channel.Session is not null)
            return channel.Session;
        var factory = new ConnectionFactory();
        if (_address.User is null)
            factory.SASL.Profile = SaslProfile.Anonymous;
        if (_serviceBus is not null)
            factory.AMQP.HostName = _serviceBus.Host;
        channel.Connection = await factory.CreateAsync(_address).ConfigureAwait(false);
        channel.Session = new Session(channel.Connection);
        return channel.Session;
    }

    /// <summary>Puts a CBS token for the entity on the connection, again shortly before it expires.</summary>
    private async Task AuthoriseAsync(Channel channel, Session session, string address)
    {
        var audience = $"sb://{_serviceBus!.Host}/{address.TrimStart('/')}";
        var now = _time.GetUtcNow();
        if (channel.Tokens.TryGetValue(audience, out var expires) && expires - now > TimeSpan.FromMinutes(5))
            return;
        var expiresAt = now + _options.TokenLifetime;
        var token = ServiceBusSas.Token(audience, _serviceBus.KeyName, _serviceBus.Key, expiresAt.ToUnixTimeSeconds());

        if (channel.Cbs is null)
        {
            var replyTo = "cbs-" + Guid.NewGuid().ToString("N");
            var receiver = new ReceiverLink(session, replyTo, new Attach { Source = new Source { Address = "$cbs" }, Target = new Target { Address = replyTo } }, null);
            channel.Cbs = (new SenderLink(session, "cbs-" + Guid.NewGuid().ToString("N"), "$cbs"), receiver, replyTo);
        }

        var (cbsSender, cbsReceiver, cbsReplyTo) = channel.Cbs.Value;
        var id = Guid.NewGuid().ToString("N");
        var request = new Message(token)
        {
            Properties = new Properties { MessageId = id, ReplyTo = cbsReplyTo },
            ApplicationProperties = new ApplicationProperties(),
        };
        request.ApplicationProperties["operation"] = "put-token";
        request.ApplicationProperties["type"] = "servicebus.windows.net:sastoken";
        request.ApplicationProperties["name"] = audience;
        await cbsSender.SendAsync(request).ConfigureAwait(false);

        while (true)
        {
            var reply = await cbsReceiver.ReceiveAsync(_options.Timeout).ConfigureAwait(false)
                ?? throw new TimeoutException("Service Bus did not answer the token request.");
            cbsReceiver.Accept(reply);
            if (!string.Equals(reply.Properties?.CorrelationId, id, StringComparison.Ordinal))
                continue;
            var status = Convert.ToInt32(reply.ApplicationProperties?["status-code"], System.Globalization.CultureInfo.InvariantCulture);
            if (status is not (200 or 202))
                throw new AmqpException(new Error(new global::Amqp.Types.Symbol("amqp:unauthorized-access"))
                {
                    Description = $"Service Bus refused the token: {status} {reply.ApplicationProperties?["status-description"]}".Trim(),
                });
            channel.Tokens[audience] = expiresAt;
            return;
        }
    }

    /// <summary>Closes the connection (for containers that dispose synchronously).</summary>
    public void Dispose()
    {
        var channel = _channel;
        _channel = null;
        channel?.Close();
        _gate.Dispose();
    }

    /// <summary>Closes the connection.</summary>
    public async ValueTask DisposeAsync()
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            var channel = _channel;
            _channel = null;
            if (channel is not null)
                await channel.CloseAsync().ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }

        _gate.Dispose();
    }

    /// <summary>
    /// One connection and what was opened on it. A publish works on the channel it started with, so
    /// work abandoned on a timeout never touches the one the next publish uses.
    /// </summary>
    private sealed class Channel
    {
        public Connection? Connection { get; set; }

        public Session? Session { get; set; }

        public Dictionary<string, SenderLink> Senders { get; } = new(StringComparer.Ordinal);

        public Dictionary<string, DateTimeOffset> Tokens { get; } = new(StringComparer.Ordinal);

        public (SenderLink Sender, ReceiverLink Receiver, string ReplyTo)? Cbs { get; set; }

        /// <summary>Opened once, and lost since.</summary>
        public bool Broken => Connection is { IsClosed: true };

        public async Task CloseAsync()
        {
            if (Connection is not { IsClosed: false } connection)
                return;
            try
            {
                await connection.CloseAsync().WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is AmqpException or TimeoutException or ObjectDisposedException or IOException)
            {
                // Already broken; nothing more to close.
            }
        }

        public void Close()
        {
            try
            {
                if (Connection is { IsClosed: false } connection)
                    connection.Close(TimeSpan.FromSeconds(2), null);
            }
            catch (Exception ex) when (ex is AmqpException or TimeoutException or ObjectDisposedException or IOException)
            {
                // Already broken; nothing more to close.
            }
        }
    }
}
