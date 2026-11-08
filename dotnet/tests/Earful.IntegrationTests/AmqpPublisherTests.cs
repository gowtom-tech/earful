using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text;
using Amqp;
using Amqp.Framing;
using Amqp.Types;
using Azure.Messaging.ServiceBus;
using Earful.Amqp;
using Earful.Testing;

namespace Earful.IntegrationTests;

/// <summary>End to end against RabbitMQ 4, ActiveMQ Artemis and the Service Bus emulator.</summary>
public sealed class AmqpPublisherTests
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static OutboxEvent Event(string category = "bug")
    {
        var id = Guid.NewGuid();
        return new OutboxEvent($"{id}:{ReportEventTypes.Created}:1", ReportEventTypes.Created, id,
            $"{{\"type\":\"{ReportEventTypes.Created}\",\"data\":{{\"reportId\":\"{id}\",\"category\":\"{category}\"}}}}");
    }

    private static async Task RabbitQueue(string name)
    {
        var management = Services.RabbitMqManagement;
        using var http = new HttpClient();
        using var request = new HttpRequestMessage(HttpMethod.Put, new Uri(management, $"/api/queues/%2F/{name}"))
        {
            Content = new StringContent("{\"durable\":true,\"arguments\":{\"x-queue-type\":\"quorum\"}}", Encoding.UTF8, "application/json"),
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes(Uri.UnescapeDataString(management.UserInfo))));
        (await http.SendAsync(request, Ct)).EnsureSuccessStatusCode();
    }

    /// <summary>An independent consumer, on its own connection.</summary>
    private static async Task<(Connection Connection, ReceiverLink Receiver)> Consume(Uri url, string address, bool anycast = false)
    {
        var user = url.UserInfo.Split(':');
        var connection = await Connection.Factory.CreateAsync(new Address(url.Host, url.Port, Uri.UnescapeDataString(user[0]), Uri.UnescapeDataString(user[1]), "/", "amqp"));
        var session = new Session(connection);
        var source = new Source { Address = address };
        if (anycast)
            source.Capabilities = [new Symbol("queue")];
        // Wait for the broker to confirm the link: on Artemis that is what creates the anycast queue.
        var attached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var receiver = new ReceiverLink(session, "test-" + Guid.NewGuid().ToString("N"), source, (_, _) => attached.TrySetResult());
        await attached.Task.WaitAsync(TimeSpan.FromSeconds(10));
        return (connection, receiver);
    }

    private static async Task<List<Message>> Receive(ReceiverLink receiver, int count, TimeSpan within)
    {
        var messages = new List<Message>();
        var deadline = DateTime.UtcNow + within;
        while (messages.Count < count && DateTime.UtcNow < deadline)
        {
            var m = await receiver.ReceiveAsync(TimeSpan.FromSeconds(1));
            if (m is null)
                continue;
            receiver.Accept(m);
            messages.Add(m);
        }

        return messages;
    }

    private static void AssertEarfulMessage(Message m, OutboxEvent e)
    {
        Assert.Equal(e.Id, m.Properties.MessageId);
        Assert.Equal(e.Type, m.Properties.Subject);
        Assert.True(m.Header.Durable);
        Assert.Equal("application/cloudevents+json; charset=utf-8", (string)m.Properties.ContentType);
        Assert.Equal(e.Type, m.ApplicationProperties["type"]);
        Assert.Equal(e.ReportId.ToString("D"), m.ApplicationProperties["reportId"]);
        Assert.Equal("bug", m.ApplicationProperties["category"]);
        Assert.Equal(e.Json, Encoding.UTF8.GetString(Assert.IsType<Data>(m.BodySection).Binary));
    }

    [Fact]
    public async Task RabbitMQ_gets_a_durable_settled_message_with_the_event_id_type_and_routing_properties()
    {
        var queue = Services.Unique("earful_bug_");
        await RabbitQueue(queue);
        var (connection, receiver) = await Consume(Services.RabbitMq, $"/queues/{queue}");
        try
        {
            await using var publisher = new AmqpPublisher(new AmqpPublisherOptions { Url = Services.RabbitMq, Address = $"/queues/{queue.Replace("bug", "{category}", StringComparison.Ordinal)}" });
            var e = Event();
            await publisher.PublishAsync(e, Ct);
            AssertEarfulMessage(Assert.Single(await Receive(receiver, 1, TimeSpan.FromSeconds(10))), e);
        }
        finally
        {
            await connection.CloseAsync();
        }
    }

    [Fact]
    public async Task RabbitMQ_refuses_a_missing_queue_and_wrong_credentials_so_the_relay_retries()
    {
        await using var missing = new AmqpPublisher(new AmqpPublisherOptions { Url = Services.RabbitMq, Address = "/queues/" + Services.Unique("missing_"), Timeout = TimeSpan.FromSeconds(5) });
        await Assert.ThrowsAnyAsync<Exception>(() => missing.PublishAsync(Event(), Ct));
        var wrong = new UriBuilder(Services.RabbitMq) { Password = "wrong" }.Uri;
        await using var refused = new AmqpPublisher(new AmqpPublisherOptions { Url = wrong, Address = "/queues/x", Timeout = TimeSpan.FromSeconds(5) });
        await Assert.ThrowsAnyAsync<Exception>(() => refused.PublishAsync(Event(), Ct));
    }

    [Fact]
    public async Task Artemis_gets_a_durable_settled_message_with_the_event_id_type_and_routing_properties()
    {
        var queue = Services.Unique("earful.bug.");
        var (connection, receiver) = await Consume(Services.Artemis, queue, anycast: true);
        try
        {
            await using var publisher = new AmqpPublisher(new AmqpPublisherOptions { Url = Services.Artemis, Address = queue.Replace("bug", "{category}", StringComparison.Ordinal) });
            var e = Event();
            await publisher.PublishAsync(e, Ct);
            AssertEarfulMessage(Assert.Single(await Receive(receiver, 1, TimeSpan.FromSeconds(10))), e);
        }
        finally
        {
            await connection.CloseAsync();
        }
    }

    [Fact]
    public async Task Service_Bus_authorises_with_a_CBS_token_and_delivers_the_event()
    {
        await using var client = new ServiceBusClient(Services.ServiceBus);
        await using var receiver = client.CreateReceiver("earful-dotnet", new ServiceBusReceiverOptions { ReceiveMode = ServiceBusReceiveMode.ReceiveAndDelete });
        while ((await receiver.ReceiveMessagesAsync(100, TimeSpan.FromSeconds(1), Ct)).Count > 0)
        {
        }

        await using var publisher = new AmqpPublisher(new AmqpPublisherOptions { ServiceBusConnectionString = Services.ServiceBus, Address = "earful-dotnet" });
        var e = Event();
        await publisher.PublishAsync(e, Ct);
        var m = await receiver.ReceiveMessageAsync(TimeSpan.FromSeconds(15), Ct);
        Assert.NotNull(m);
        Assert.Equal(e.Id, m.MessageId);
        Assert.Equal(e.Type, m.Subject);
        Assert.Equal("application/cloudevents+json; charset=utf-8", m.ContentType);
        Assert.Equal("bug", m.ApplicationProperties["category"]);
        Assert.Equal(e.Json, m.Body.ToString());
    }

    [Fact]
    public async Task Delivers_every_event_once_per_id_through_the_relay_after_the_broker_was_down()
    {
        var queue = Services.Unique("earful_relay_");
        await RabbitQueue(queue);
        var (connection, receiver) = await Consume(Services.RabbitMq, $"/queues/{queue}");
        var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        var port = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();

        // The publisher talks to a port where, at first, nothing listens: the broker is down.
        await using var publisher = new AmqpPublisher(new AmqpPublisherOptions
        {
            Url = new UriBuilder(Services.RabbitMq) { Host = "127.0.0.1", Port = port }.Uri,
            Address = $"/queues/{queue}",
            Timeout = TimeSpan.FromSeconds(2),
        });
        var options = new EventOptions
        {
            Source = "https://shop.example",
            Interval = TimeSpan.FromMilliseconds(20),
            BackoffBase = TimeSpan.FromMilliseconds(20),
            BackoffMax = TimeSpan.FromMilliseconds(100),
            PublishTimeout = TimeSpan.FromSeconds(3),

            // Out of reach: how many attempts fit in the outage depends on the machine.
            MaxAttempts = 1_000,
        };
        var raw = new MemoryFeedbackStore();
        var store = (ITriageStore)EventingStore.Wrap(raw, [publisher], options);
        var ids = new List<string>();
        using (var relay = new EventRelay(store, [publisher], options))
        {
            using var first = new EventRelayService(relay, options);
            await first.StartAsync(Ct);
            for (var i = 0; i < 5; i++)
            {
                var report = Services.Report();
                await store.SaveAsync(report, Ct);
                ids.Add(ReportEvents.EventId(report.Id, ReportEventTypes.Created, 1));
            }

            // Wait until the outage has actually been met: every delivery tried and failed at least once.
            var outage = DateTime.UtcNow.AddSeconds(10);
            while (!(raw.Outbox.Count == 5 && raw.Outbox.Values.All(d => d.Attempts >= 1 && d.LastError is not null)) && DateTime.UtcNow < outage)
                await Task.Delay(10, Ct);
            await first.StopAsync(Ct);
        }

        // The broker comes up (a proxy to it starts listening), and a new relay starts.
        using var proxy = Proxy.Start(port, Services.RabbitMq.Host, Services.RabbitMq.Port);
        using var relay2 = new EventRelay(store, [publisher], options);
        using var second = new EventRelayService(relay2, options);
        await second.StartAsync(Ct);
        var received = await Receive(receiver, 5, TimeSpan.FromSeconds(20));
        received.AddRange(await Receive(receiver, 1, TimeSpan.FromMilliseconds(500)));
        await second.StopAsync(Ct);
        await connection.CloseAsync();

        Assert.Equal(ids.Order(StringComparer.Ordinal), received.Select(m => (string)m.Properties.MessageId).Order(StringComparer.Ordinal));
    }

    /// <summary>A TCP proxy from a local port to the broker: "the broker comes up".</summary>
    private sealed class Proxy : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _stop = new();

        private Proxy(TcpListener listener) => _listener = listener;

        public static Proxy Start(int port, string host, int target)
        {
            var listener = new TcpListener(IPAddress.Loopback, port);
            listener.Start();
            var proxy = new Proxy(listener);
            _ = Task.Run(async () =>
            {
                while (!proxy._stop.IsCancellationRequested)
                {
                    TcpClient client;
                    try
                    {
                        client = await listener.AcceptTcpClientAsync(proxy._stop.Token);
                    }
                    catch (OperationCanceledException)
                    {
                        return;
                    }

                    var upstream = new TcpClient();
                    await upstream.ConnectAsync(host, target);
                    _ = client.GetStream().CopyToAsync(upstream.GetStream(), proxy._stop.Token);
                    _ = upstream.GetStream().CopyToAsync(client.GetStream(), proxy._stop.Token);
                }
            });
            return proxy;
        }

        public void Dispose()
        {
            _stop.Cancel();
            _listener.Stop();
            _stop.Dispose();
        }
    }
}
