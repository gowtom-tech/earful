using Amazon.Runtime;
using Amazon.SimpleNotificationService;
using Amazon.SimpleNotificationService.Model;
using Amazon.SQS;
using Amazon.SQS.Model;
using Earful.Aws;
using Earful.Testing;

namespace Earful.IntegrationTests;

/// <summary>Against LocalStack: SQS standard and FIFO queues, and SNS fanned out to a queue.</summary>
public sealed class AwsPublisherTests : IDisposable
{
    private static readonly BasicAWSCredentials Credentials = new("test", "test");
    private readonly AmazonSQSClient _sqs = new(Credentials, new AmazonSQSConfig { ServiceURL = Services.LocalStack, AuthenticationRegion = "us-east-1" });
    private readonly AmazonSimpleNotificationServiceClient _sns = new(Credentials, new AmazonSimpleNotificationServiceConfig { ServiceURL = Services.LocalStack, AuthenticationRegion = "us-east-1" });

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static OutboxEvent Event()
    {
        var id = Guid.NewGuid();
        return new OutboxEvent($"{id}:{ReportEventTypes.Created}:1", ReportEventTypes.Created, id,
            $"{{\"type\":\"{ReportEventTypes.Created}\",\"data\":{{\"reportId\":\"{id}\",\"category\":\"bug\"}}}}");
    }

    private async Task<string> Queue(bool fifo = false)
    {
        var name = Services.Unique("earful-") + (fifo ? ".fifo" : "");
        var response = await _sqs.CreateQueueAsync(new CreateQueueRequest
        {
            QueueName = name,
            Attributes = fifo ? new Dictionary<string, string> { ["FifoQueue"] = "true" } : [],
        }, Ct);
        return response.QueueUrl;
    }

    private async Task<List<Message>> Receive(string queueUrl, int want, TimeSpan within)
    {
        var messages = new List<Message>();
        var deadline = DateTime.UtcNow + within;
        while (messages.Count < want && DateTime.UtcNow < deadline)
        {
            var response = await _sqs.ReceiveMessageAsync(new ReceiveMessageRequest
            {
                QueueUrl = queueUrl,
                MaxNumberOfMessages = 10,
                WaitTimeSeconds = 1,
                MessageAttributeNames = ["All"],
                MessageSystemAttributeNames = ["All"],
            }, Ct);
            messages.AddRange(response.Messages ?? []);
        }

        return messages;
    }

    private async Task<string> Subscribe(string topicArn, string queueUrl)
    {
        var arn = (await _sqs.GetQueueAttributesAsync(queueUrl, ["QueueArn"], Ct)).Attributes["QueueArn"];
        await _sns.SubscribeAsync(new SubscribeRequest
        {
            TopicArn = topicArn,
            Protocol = "sqs",
            Endpoint = arn,
            Attributes = new Dictionary<string, string> { ["RawMessageDelivery"] = "true" },
        }, Ct);
        return arn;
    }

    [Fact]
    public async Task SQS_gets_the_CloudEvent_as_the_body_with_routing_attributes()
    {
        var url = await Queue();
        var e = Event();
        await new SqsPublisher(_sqs, new SqsPublisherOptions { QueueUrl = url }).PublishAsync(e, Ct);
        var m = Assert.Single(await Receive(url, 1, TimeSpan.FromSeconds(10)));
        Assert.Equal(e.Json, m.Body);
        Assert.Equal(e.Type, m.MessageAttributes["type"].StringValue);
        Assert.Equal(e.ReportId.ToString("D"), m.MessageAttributes["reportId"].StringValue);
        Assert.Equal("bug", m.MessageAttributes["category"].StringValue);
    }

    [Fact]
    public async Task SQS_gets_U_FFFD_for_the_characters_it_refuses_so_visitor_text_cannot_dead_letter_an_event()
    {
        var url = await Queue();
        var e = Event() with { Json = "{\"data\":{\"message\":\"a\uFFFEb\uFFFFc \U0001F600 ok\"}}" };
        await new SqsPublisher(_sqs, new SqsPublisherOptions { QueueUrl = url }).PublishAsync(e, Ct);
        var m = Assert.Single(await Receive(url, 1, TimeSpan.FromSeconds(10)));
        Assert.Equal("{\"data\":{\"message\":\"a\uFFFDb\uFFFDc \U0001F600 ok\"}}", m.Body);
    }

    [Fact]
    public async Task A_FIFO_queue_deduplicates_by_event_id_and_groups_by_report_id()
    {
        var url = await Queue(fifo: true);
        var e = Event();
        var publisher = new SqsPublisher(_sqs, new SqsPublisherOptions { QueueUrl = url });
        await publisher.PublishAsync(e, Ct);
        await publisher.PublishAsync(e, Ct);
        var m = Assert.Single(await Receive(url, 2, TimeSpan.FromSeconds(3)));
        Assert.Equal(e.Id, m.Attributes["MessageDeduplicationId"]);
        Assert.Equal(e.ReportId.ToString("D"), m.Attributes["MessageGroupId"]);
    }

    [Fact]
    public async Task A_missing_queue_throws_so_the_relay_retries()
    {
        var missing = $"{Services.LocalStack}/000000000000/{Services.Unique("missing-")}";
        await Assert.ThrowsAnyAsync<Exception>(() => new SqsPublisher(_sqs, new SqsPublisherOptions { QueueUrl = missing }).PublishAsync(Event(), Ct));
    }

    [Fact]
    public async Task SNS_fans_out_to_a_queue_with_attributes_for_filter_policies()
    {
        var topic = (await _sns.CreateTopicAsync(Services.Unique("earful-"), Ct)).TopicArn;
        var url = await Queue();
        await Subscribe(topic, url);
        var e = Event();
        await new SnsPublisher(_sns, new SnsPublisherOptions { TopicArn = topic }).PublishAsync(e, Ct);
        var m = Assert.Single(await Receive(url, 1, TimeSpan.FromSeconds(10)));
        Assert.Equal(e.Json, m.Body);
        Assert.Equal("bug", m.MessageAttributes["category"].StringValue);
    }

    [Fact]
    public async Task A_FIFO_topic_deduplicates_by_event_id()
    {
        var topic = (await _sns.CreateTopicAsync(new CreateTopicRequest
        {
            Name = Services.Unique("earful-") + ".fifo",
            Attributes = new Dictionary<string, string> { ["FifoTopic"] = "true" },
        }, Ct)).TopicArn;
        var url = await Queue(fifo: true);
        await Subscribe(topic, url);
        var e = Event();
        var publisher = new SnsPublisher(_sns, new SnsPublisherOptions { TopicArn = topic });
        await publisher.PublishAsync(e, Ct);
        await publisher.PublishAsync(e, Ct);
        Assert.Single(await Receive(url, 2, TimeSpan.FromSeconds(3)));
    }

    [Fact]
    public async Task Delivers_every_report_once_through_the_relay()
    {
        var url = await Queue();
        var publisher = new SqsPublisher(_sqs, new SqsPublisherOptions { QueueUrl = url });
        var options = new EventOptions { Source = "https://shop.example" };
        var store = (ITriageStore)EventingStore.Wrap(new MemoryFeedbackStore(), [publisher], options);
        var ids = new List<string>();
        for (var i = 0; i < 3; i++)
        {
            var report = Services.Report();
            await store.SaveAsync(report, Ct);
            ids.Add(ReportEvents.EventId(report.Id, ReportEventTypes.Created, 1));
        }

        using var relay = new EventRelay(store, [publisher], options);
        Assert.Equal(3, (await relay.RelayOnceAsync(Ct))["sqs"].Delivered);
        Assert.Equal(0, (await relay.RelayOnceAsync(Ct))["sqs"].Claimed);
        var received = await Receive(url, 4, TimeSpan.FromSeconds(4));
        Assert.Equal(ids.Order(StringComparer.Ordinal), received.Select(m => System.Text.Json.JsonDocument.Parse(m.Body).RootElement.GetProperty("id").GetString()).Order(StringComparer.Ordinal));
    }

    public void Dispose()
    {
        _sqs.Dispose();
        _sns.Dispose();
    }
}
