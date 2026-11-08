using Amazon.SQS;
using Earful.Aws;
using Microsoft.Extensions.DependencyInjection;

namespace Earful.Tests;

public class AwsPublisherTests
{
    private static OutboxEvent Event(string json) => new("r:t:1", ReportEventTypes.Created, Guid.Parse("3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e"), json);

    [Fact]
    public void Carry_type_reportId_and_category_when_there_is_one()
    {
        Assert.Equal(
            [("type", ReportEventTypes.Created), ("reportId", "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e"), ("category", "bug")],
            AwsEvents.Attributes(Event("{\"data\":{\"category\":\"bug\"}}")));
        Assert.Equal(["type", "reportId"], AwsEvents.Attributes(Event("{\"data\":{}}")).Select(a => a.Name));
        Assert.Null(AwsEvents.Category("not json"));
    }

    [Fact]
    public void Recognise_FIFO_queues_and_topics()
    {
        Assert.True(AwsEvents.IsFifo("https://sqs.eu-west-1.amazonaws.com/123/tasks.fifo"));
        Assert.False(AwsEvents.IsFifo("arn:aws:sns:eu-west-1:123:tasks"));
    }

    [Fact]
    public void Need_a_queue_or_topic_and_take_names_and_email_opt_in_from_options()
    {
        using var sqs = new AmazonSQSClient(new Amazon.Runtime.BasicAWSCredentials("a", "b"), Amazon.RegionEndpoint.EUWest1);
        using var sns = new Amazon.SimpleNotificationService.AmazonSimpleNotificationServiceClient(new Amazon.Runtime.BasicAWSCredentials("a", "b"), Amazon.RegionEndpoint.EUWest1);
        Assert.ThrowsAny<ArgumentException>(() => new SqsPublisher(sqs, new SqsPublisherOptions()));
        Assert.ThrowsAny<ArgumentException>(() => new SnsPublisher(sns, new SnsPublisherOptions()));
        var p = new SqsPublisher(sqs, new SqsPublisherOptions { QueueUrl = "https://q" });
        Assert.Equal(("sqs", false), (p.Name, ((IEventPublisher)p).IncludeContactEmail));
        Assert.Equal("sns", new SnsPublisher(sns, new SnsPublisherOptions { TopicArn = "arn:aws:sns:eu-west-1:1:t" }).Name);
    }

    [Fact]
    public void Register_as_event_publishers()
    {
        var services = new ServiceCollection();
        using var sqs = new AmazonSQSClient(new Amazon.Runtime.BasicAWSCredentials("a", "b"), Amazon.RegionEndpoint.EUWest1);
        services.AddEarful(o => o.Events.Source = "https://shop.example")
            .AddStore(_ => new Earful.Testing.MemoryFeedbackStore())
            .AddSqsPublisher(o => o.QueueUrl = "https://q", _ => sqs)
            .AddSnsPublisher(o => o.TopicArn = "arn:aws:sns:eu-west-1:1:t", _ => new Amazon.SimpleNotificationService.AmazonSimpleNotificationServiceClient(new Amazon.Runtime.BasicAWSCredentials("a", "b"), Amazon.RegionEndpoint.EUWest1));
        using var sp = services.BuildServiceProvider();
        Assert.Equal(["sqs", "sns"], sp.GetServices<IEventPublisher>().Select(p => p.Name));
    }
}
