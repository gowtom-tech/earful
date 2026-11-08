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
/// the TypeScript <c>@earful/amqp</c>.
/// </summary>
[Experimental("EARFUL001", UrlFormat = "https://github.com/gowtom-tech/earful/blob/main/docs/versioning.md#stability-levels-from-10")]
public sealed class AmqpPublisher : IEventPublisher, IAsyncDisposable, IDisposable
{
    private readonly AmqpPublisherOptions _options;
    private readonly TimeProvider _time;
    private readonly ServiceBusSettings? _serviceBus;
    private readonly Address _address;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Dictionary<string, SenderLink> _senders = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DateTimeOffset> _tokens = new(StringComparer.Ordinal);
    private Connection? _connection;
    private Session? _session;
    private (SenderLink Sender, ReceiverLink Receiver, string ReplyTo)? _cbs;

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
        {
            _serviceBus = ServiceBusSettings.Parse(connectionString);
            var tls = !_serviceBus.Emulator;
            _address = new Address(_serviceBus.Host, _serviceBus.Port ?? (tls ? 5671 : 5672), null, null, "/", tls ? "AMQPS" : "AMQP");
        }
        else
        {
            var url = options.Url!;
            if (!url.IsAbsoluteUri || (url.Scheme != "amqp" && url.Scheme != "amqps"))
                throw new ArgumentException("The AMQP url must start with amqp:// or amqps://.", nameof(options));
            var tls = url.Scheme == "amqps";
            var userInfo = url.UserInfo.Split(':', 2);
            var user = userInfo[0].Length > 0 ? Uri.UnescapeDataString(userInfo[0]) : null;
            var password = user is not null && userInfo.Length > 1 ? Uri.UnescapeDataString(userInfo[1]) : null;
            _address = new Address(url.Host, url.IsDefaultPort || url.Port <= 0 ? (tls ? 5671 : 5672) : url.Port, user, password, "/", tls ? "AMQPS" : "AMQP");
        }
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
            await SendAsync(address, AmqpMessages.ToMessage(outboxEvent)).WaitAsync(_options.Timeout, _time, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            // Whatever went wrong (refused, lost, timed out), start afresh next time.
            await ResetAsync().ConfigureAwait(false);
            throw;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task SendAsync(string address, Message message)
    {
        var session = await OpenAsync().ConfigureAwait(false);
        if (_serviceBus is not null)
            await AuthoriseAsync(session, address).ConfigureAwait(false);
        if (!_senders.TryGetValue(address, out var sender) || sender.IsClosed)
        {
            sender = new SenderLink(session, "earful-" + Guid.NewGuid().ToString("N"), address);
            _senders[address] = sender;
        }

        // Settled: completes only when the broker accepts the message; a rejection or release throws.
        await sender.SendAsync(message).ConfigureAwait(false);
    }

    private async Task<Session> OpenAsync()
    {
        if (_connection is { IsClosed: false } && _session is not null)
            return _session;
        var factory = new ConnectionFactory();
        if (_address.User is null)
            factory.SASL.Profile = SaslProfile.Anonymous;
        if (_serviceBus is not null)
            factory.AMQP.HostName = _serviceBus.Host;
        _connection = await factory.CreateAsync(_address).ConfigureAwait(false);
        _session = new Session(_connection);
        return _session;
    }

    /// <summary>Puts a CBS token for the entity on the connection, again shortly before it expires.</summary>
    private async Task AuthoriseAsync(Session session, string address)
    {
        var audience = $"sb://{_serviceBus!.Host}/{address.TrimStart('/')}";
        var now = _time.GetUtcNow();
        if (_tokens.TryGetValue(audience, out var expires) && expires - now > TimeSpan.FromMinutes(5))
            return;
        var expiresAt = now + _options.TokenLifetime;
        var token = ServiceBusSas.Token(audience, _serviceBus.KeyName, _serviceBus.Key, expiresAt.ToUnixTimeSeconds());

        if (_cbs is null)
        {
            var replyTo = "cbs-" + Guid.NewGuid().ToString("N");
            var receiver = new ReceiverLink(session, replyTo, new Attach { Source = new Source { Address = "$cbs" }, Target = new Target { Address = replyTo } }, null);
            _cbs = (new SenderLink(session, "cbs-" + Guid.NewGuid().ToString("N"), "$cbs"), receiver, replyTo);
        }

        var (cbsSender, cbsReceiver, cbsReplyTo) = _cbs.Value;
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
            _tokens[audience] = expiresAt;
            return;
        }
    }

    private async Task ResetAsync()
    {
        var connection = _connection;
        _connection = null;
        _session = null;
        _cbs = null;
        _senders.Clear();
        _tokens.Clear();
        if (connection is { IsClosed: false })
        {
            try
            {
                await connection.CloseAsync().WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is AmqpException or TimeoutException or ObjectDisposedException or IOException)
            {
                // Already broken; nothing more to close.
            }
        }
    }

    /// <summary>Closes the connection (for containers that dispose synchronously).</summary>
    public void Dispose()
    {
        var connection = _connection;
        _connection = null;
        _session = null;
        _cbs = null;
        _senders.Clear();
        _tokens.Clear();
        try
        {
            if (connection is { IsClosed: false })
                connection.Close(TimeSpan.FromSeconds(2), null);
        }
        catch (Exception ex) when (ex is AmqpException or TimeoutException or ObjectDisposedException or IOException)
        {
            // Already broken; nothing more to close.
        }

        _gate.Dispose();
    }

    /// <summary>Closes the connection.</summary>
    public async ValueTask DisposeAsync()
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            await ResetAsync().ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }

        _gate.Dispose();
    }
}
