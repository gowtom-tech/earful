using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using Amqp;
using Amqp.Framing;
using Amqp.Listener;
using Earful.Amqp;

namespace Earful.Tests;

public class AmqpMessageTests
{
    internal static OutboxEvent Created(string category = "bug")
    {
        var id = Guid.NewGuid();
        return new OutboxEvent($"{id}:{ReportEventTypes.Created}:1", ReportEventTypes.Created, id,
            $"{{\"type\":\"{ReportEventTypes.Created}\",\"data\":{{\"category\":\"{category}\",\"message\":\"café\"}}}}");
    }

    private static readonly OutboxEvent Status = new(
        "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e:dev.earful.report.status_changed.v1:1",
        ReportEventTypes.StatusChanged,
        Guid.Parse("3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e"),
        "{\"type\":\"dev.earful.report.status_changed.v1\",\"data\":{\"status\":\"addressed\"}}");

    [Fact]
    public void Is_durable_keyed_by_the_event_id_with_the_type_as_subject_and_routing_properties()
    {
        var e = Created();
        var m = AmqpMessages.ToMessage(e);
        Assert.True(m.Header.Durable);
        Assert.Equal(e.Id, m.Properties.MessageId);
        Assert.Equal(e.Type, m.Properties.Subject);
        Assert.Equal("application/cloudevents+json; charset=utf-8", (string)m.Properties.ContentType);
        Assert.Equal(e.Type, m.ApplicationProperties["type"]);
        Assert.Equal(e.ReportId.ToString("D"), m.ApplicationProperties["reportId"]);
        Assert.Equal("bug", m.ApplicationProperties["category"]);
        var data = Assert.IsType<Data>(m.BodySection);
        Assert.Equal(Encoding.UTF8.GetBytes(e.Json), data.Binary);
    }

    [Fact]
    public void Leaves_category_out_when_the_event_has_none()
    {
        var m = AmqpMessages.ToMessage(Status);
        Assert.False(m.ApplicationProperties.Map.ContainsKey("category"));
        Assert.Equal(2, m.ApplicationProperties.Map.Count);
    }

    [Fact]
    public void Fills_category_and_type_in_addresses_with_none_when_there_is_no_category()
    {
        Assert.Equal("/queues/earful-bug", AmqpMessages.ResolveAddress("/queues/earful-{category}", Created()));
        Assert.Equal("/queues/earful-none", AmqpMessages.ResolveAddress("/queues/earful-{category}", Status));
        Assert.Equal("earful.dev.earful.report.status_changed.v1", AmqpMessages.ResolveAddress("earful.{type}", Status));
        Assert.Equal("tasks", AmqpMessages.ResolveAddress("tasks", Created()));
    }

    [Fact]
    public void Writes_the_same_SAS_token_as_the_TypeScript_publisher()
    {
        // packages/amqp/test/amqp.test.ts pins the same token for the same inputs.
        Assert.Equal(
            "SharedAccessSignature sr=sb%3A%2F%2Facme.servicebus.windows.net%2Fearful-bug&sig=x4FxCLq1WtXe9dRB4DT8NS28z8OQm4eKgY9j0EYI%2FEk%3D&se=1800000000&skn=send",
            ServiceBusSas.Token("sb://acme.servicebus.windows.net/earful-bug", "send", "secret-key", 1_800_000_000));
        var expected = Convert.ToBase64String(HMACSHA256.HashData(Encoding.UTF8.GetBytes("secret-key"),
            Encoding.UTF8.GetBytes(Uri.EscapeDataString("sb://acme.servicebus.windows.net/earful-bug") + "\n1800000000")));
        Assert.Contains("sig=" + Uri.EscapeDataString(expected) + "&", ServiceBusSas.Token("sb://acme.servicebus.windows.net/earful-bug", "send", "secret-key", 1_800_000_000), StringComparison.Ordinal);
    }

    [Fact]
    public void Parses_a_Service_Bus_connection_string()
    {
        Assert.Equal(new ServiceBusSettings("acme.servicebus.windows.net", null, "send", "abc=", false),
            ServiceBusSettings.Parse("Endpoint=sb://acme.servicebus.windows.net/;SharedAccessKeyName=send;SharedAccessKey=abc=;EntityPath=x"));
        Assert.Equal(new ServiceBusSettings("localhost", 56802, "k", "v", true),
            ServiceBusSettings.Parse("Endpoint=sb://localhost:56802;SharedAccessKeyName=k;SharedAccessKey=v;UseDevelopmentEmulator=true"));
        Assert.Throws<ArgumentException>(() => ServiceBusSettings.Parse("Endpoint=sb://x"));
    }

    [Fact]
    public void Needs_exactly_one_of_url_and_connection_string_an_address_and_an_amqp_url()
    {
        Assert.ThrowsAny<ArgumentException>(() => new AmqpPublisher(new AmqpPublisherOptions { Address = "q" }));
        Assert.ThrowsAny<ArgumentException>(() => new AmqpPublisher(new AmqpPublisherOptions
        {
            Address = "q",
            Url = new Uri("amqp://x"),
            ServiceBusConnectionString = "Endpoint=sb://x;SharedAccessKeyName=a;SharedAccessKey=b",
        }));
        Assert.ThrowsAny<ArgumentException>(() => new AmqpPublisher(new AmqpPublisherOptions { Address = "", Url = new Uri("amqp://x") }));
        Assert.ThrowsAny<ArgumentException>(() => new AmqpPublisher(new AmqpPublisherOptions { Address = "q", Url = new Uri("http://x") }));
        var publisher = new AmqpPublisher(new AmqpPublisherOptions { Address = "q", Url = new Uri("amqp://localhost") });
        Assert.Equal(("amqp", false), (publisher.Name, ((IEventPublisher)publisher).IncludeContactEmail));
    }

    [Fact]
    public async Task Fails_rather_than_hangs_when_nothing_is_listening()
    {
        await using var publisher = new AmqpPublisher(new AmqpPublisherOptions { Address = "q", Url = new Uri("amqp://127.0.0.1:1"), Timeout = TimeSpan.FromSeconds(3) });
        await Assert.ThrowsAnyAsync<Exception>(() => publisher.PublishAsync(Created(), TestContext.Current.CancellationToken));
    }
}

/// <summary>Service Bus's CBS exchange against a fake $cbs node (the emulator accepts any key).</summary>
public sealed class AmqpCbsTests
{
    private sealed class Cbs(int status) : IRequestProcessor
    {
        public List<Message> Tokens { get; } = [];

        public int Credit => 10;

        public void Process(RequestContext requestContext)
        {
            Tokens.Add(requestContext.Message);
            var response = new Message
            {
                Properties = new Properties { CorrelationId = requestContext.Message.Properties.MessageId },
                ApplicationProperties = new ApplicationProperties(),
            };
            response.ApplicationProperties["status-code"] = status;
            response.ApplicationProperties["status-description"] = status == 200 ? "OK" : "Unauthorized";
            requestContext.Complete(response);
        }
    }

    private sealed class Queue : IMessageProcessor
    {
        public List<Message> Messages { get; } = [];

        public int Credit => 10;

        public void Process(MessageContext messageContext)
        {
            Messages.Add(messageContext.Message);
            messageContext.Complete();
        }
    }

    private static (ContainerHost Host, Cbs Cbs, Queue Queue, int Port) Start(int status)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        var host = new ContainerHost(new Address($"amqp://127.0.0.1:{port}"));
        host.Listeners[0].SASL.EnableAnonymousMechanism = true;
        var cbs = new Cbs(status);
        var queue = new Queue();
        host.RegisterRequestProcessor("$cbs", cbs);
        host.RegisterMessageProcessor("earful-bug", queue);
        host.Open();
        return (host, cbs, queue, port);
    }

    [Fact]
    public async Task Puts_a_SAS_token_for_the_entity_once_then_sends()
    {
        var (host, cbs, queue, port) = Start(200);
        try
        {
            await using var publisher = new AmqpPublisher(new AmqpPublisherOptions
            {
                ServiceBusConnectionString = $"Endpoint=sb://127.0.0.1:{port};SharedAccessKeyName=send;SharedAccessKey=k;UseDevelopmentEmulator=true",
                Address = "earful-{category}",
                Timeout = TimeSpan.FromSeconds(5),
            });
            var e = AmqpMessageTests.Created();
            await publisher.PublishAsync(e, TestContext.Current.CancellationToken);
            await publisher.PublishAsync(e, TestContext.Current.CancellationToken);

            var token = Assert.Single(cbs.Tokens);
            Assert.Equal("put-token", token.ApplicationProperties["operation"]);
            Assert.Equal("servicebus.windows.net:sastoken", token.ApplicationProperties["type"]);
            Assert.Equal("sb://127.0.0.1/earful-bug", token.ApplicationProperties["name"]);
            Assert.Matches(@"^SharedAccessSignature sr=sb%3A%2F%2F127\.0\.0\.1%2Fearful-bug&sig=.+&se=\d+&skn=send$", (string)token.Body);
            Assert.Equal([e.Id, e.Id], queue.Messages.Select(m => (string)m.Properties.MessageId));
        }
        finally
        {
            host.Close();
        }
    }

    [Fact]
    public async Task Throws_and_sends_nothing_when_the_token_is_refused()
    {
        var (host, _, queue, port) = Start(401);
        try
        {
            await using var publisher = new AmqpPublisher(new AmqpPublisherOptions
            {
                ServiceBusConnectionString = $"Endpoint=sb://127.0.0.1:{port};SharedAccessKeyName=send;SharedAccessKey=wrong;UseDevelopmentEmulator=true",
                Address = "earful-bug",
                Timeout = TimeSpan.FromSeconds(5),
            });
            var error = await Assert.ThrowsAnyAsync<Exception>(() => publisher.PublishAsync(AmqpMessageTests.Created(), TestContext.Current.CancellationToken));
            Assert.Contains("401", error.Message, StringComparison.Ordinal);
            Assert.Empty(queue.Messages);
        }
        finally
        {
            host.Close();
        }
    }

    [Fact]
    public void Registers_named_publishers()
    {
        var services = new Microsoft.Extensions.DependencyInjection.ServiceCollection();
        Microsoft.Extensions.DependencyInjection.AmqpEarfulBuilderExtensions.AddAmqpPublisher(
            Microsoft.Extensions.DependencyInjection.EarfulServiceCollectionExtensions.AddEarful(services, o => o.Events.Source = "https://shop.example")
                .AddStore(_ => new Earful.Testing.MemoryFeedbackStore()),
            o =>
            {
                o.Url = new Uri("amqp://localhost");
                o.Address = "q";
                o.Name = "tasks";
            });
        using var sp = Microsoft.Extensions.DependencyInjection.ServiceCollectionContainerBuilderExtensions.BuildServiceProvider(services);
        var publisher = Assert.IsType<AmqpPublisher>(Assert.Single(Microsoft.Extensions.DependencyInjection.ServiceProviderServiceExtensions.GetServices<IEventPublisher>(sp)));
        Assert.Equal("tasks", publisher.Name);
    }
}

/// <summary>A publish that times out while its connection is still opening.</summary>
public sealed class AmqpAbandonedWorkTests
{
    private sealed class Queue : IMessageProcessor
    {
        public System.Collections.Concurrent.ConcurrentQueue<Message> Messages { get; } = new();

        public int Credit => 10;

        public void Process(MessageContext messageContext)
        {
            Messages.Enqueue(messageContext.Message);
            messageContext.Complete();
        }
    }

    /// <summary>
    /// Forwards to <paramref name="upstream"/>, holding what the first client sends until
    /// <c>Release</c>, and tells when that first client closes its side.
    /// </summary>
    private sealed class SlowProxy : IDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _stop = new();

        public SlowProxy(int upstream)
        {
            _listener.Start();
            _ = AcceptAsync(upstream);
        }

        public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;

        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource FirstClientClosed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        private async Task AcceptAsync(int upstream)
        {
            var first = true;
            while (!_stop.IsCancellationRequested)
            {
                TcpClient client;
                try
                {
                    client = await _listener.AcceptTcpClientAsync(_stop.Token);
                }
                catch (OperationCanceledException)
                {
                    return;
                }

                var server = new TcpClient();
                await server.ConnectAsync(IPAddress.Loopback, upstream);
                var isFirst = first;
                first = false;
                _ = PumpAsync(server.GetStream(), client.GetStream(), null);
                _ = Task.Run(async () =>
                {
                    await Release.Task;
                    await PumpAsync(client.GetStream(), server.GetStream(), isFirst ? FirstClientClosed : null);
                });
            }
        }

        private async Task PumpAsync(Stream from, Stream to, TaskCompletionSource? closed)
        {
            var buffer = new byte[8192];
            try
            {
                int read;
                while ((read = await from.ReadAsync(buffer, _stop.Token)) > 0)
                    await to.WriteAsync(buffer.AsMemory(0, read), _stop.Token);
            }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException or OperationCanceledException or SocketException)
            {
                // A side went away.
            }

            closed?.TrySetResult();
        }

        public void Dispose()
        {
            _stop.Cancel();
            _listener.Stop();
            _stop.Dispose();
        }
    }

    [Fact]
    public async Task Closes_the_connection_of_a_publish_that_timed_out_while_opening_and_never_sends_its_message()
    {
        var ct = TestContext.Current.CancellationToken;
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        var host = new ContainerHost(new Address($"amqp://127.0.0.1:{port}"));
        host.Listeners[0].SASL.EnableAnonymousMechanism = true;
        var queue = new Queue();
        host.RegisterMessageProcessor("q", queue);
        host.Open();
        using var proxy = new SlowProxy(port);
        try
        {
            await using var publisher = new AmqpPublisher(new AmqpPublisherOptions
            {
                Url = new Uri($"amqp://127.0.0.1:{proxy.Port}"),
                Address = "q",
                Timeout = TimeSpan.FromMilliseconds(1500),
            });
            var late = AmqpMessageTests.Created();
            await Assert.ThrowsAnyAsync<TimeoutException>(() => publisher.PublishAsync(late, ct));

            // The broker answers after all; the abandoned open completes in the background.
            proxy.Release.SetResult();
            await proxy.FirstClientClosed.Task.WaitAsync(TimeSpan.FromSeconds(10), ct);

            var next = AmqpMessageTests.Created();
            await publisher.PublishAsync(next, ct);
            Assert.Equal([next.Id], queue.Messages.Select(m => (string)m.Properties.MessageId));
        }
        finally
        {
            host.Close();
        }
    }
}
