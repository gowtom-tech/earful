/**
 * Against LocalStack: SQS standard and FIFO queues, and an SNS topic fanned out to a queue. The
 * clients find credentials through the SDK's default chain (the environment, here).
 */
import { createServer, type Server, Socket } from "node:net";
import { CreateTopicCommand, SNSClient, SubscribeCommand } from "@aws-sdk/client-sns";
import { CreateQueueCommand, GetQueueAttributesCommand, type Message, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { type OutboxEvent, REPORT_CREATED, startEventRelay, withEvents } from "@earful-dev/core";
import { MemoryFeedbackStore, silentLogger } from "@earful-dev/core/testing";
import { report, services, uniqueName } from "@earful-dev/test-support";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SnsPublisher } from "../src/sns.js";
import { SqsPublisher } from "../src/sqs.js";

const endpoint = services.localstackEndpoint;
const region = "us-east-1";
beforeAll(() => {
  // The default credential chain reads these; LocalStack accepts any.
  process.env.AWS_ACCESS_KEY_ID ??= "test";
  process.env.AWS_SECRET_ACCESS_KEY ??= "test";
});
const sqs = () => new SQSClient({ region, endpoint });
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers) await close();
});

function event(category = "bug"): OutboxEvent {
  const id = crypto.randomUUID();
  return {
    id: `${id}:${REPORT_CREATED}:1`,
    type: REPORT_CREATED,
    reportId: id,
    json: JSON.stringify({ type: REPORT_CREATED, data: { reportId: id, category } }),
  };
}

async function queue(fifo = false) {
  const name = uniqueName("earful") + (fifo ? ".fifo" : "");
  const out = await sqs().send(new CreateQueueCommand({ QueueName: name, Attributes: fifo ? { FifoQueue: "true" } : {} }));
  return out.QueueUrl!;
}

async function receive(queueUrl: string, want: number, ms = 10_000): Promise<Message[]> {
  const client = sqs();
  const messages: Message[] = [];
  const deadline = Date.now() + ms;
  while (messages.length < want && Date.now() < deadline) {
    const out = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        MessageAttributeNames: ["All"],
        MessageSystemAttributeNames: ["All"],
      }),
    );
    messages.push(...(out.Messages ?? []));
  }
  return messages;
}

describe("SQS", () => {
  it("sends the CloudEvent as the body with routing attributes", async () => {
    const url = await queue();
    const e = event();
    await new SqsPublisher({ queueUrl: url, region, endpoint }).publish(e, AbortSignal.timeout(10_000));
    const [m] = await receive(url, 1);
    expect(m?.Body).toBe(e.json);
    expect(m?.MessageAttributes).toEqual({
      type: { DataType: "String", StringValue: e.type },
      reportId: { DataType: "String", StringValue: e.reportId },
      category: { DataType: "String", StringValue: "bug" },
    });
  });

  it("replaces the characters SQS refuses with U+FFFD, so visitor text cannot dead-letter an event", async () => {
    const url = await queue();
    const e = { ...event(), json: `{"data":{"message":"a\uFFFEb\uFFFFc \u{1F600} ok"}}` };
    await new SqsPublisher({ queueUrl: url, region, endpoint }).publish(e, AbortSignal.timeout(10_000));
    const [m] = await receive(url, 1);
    expect(m?.Body).toBe(`{"data":{"message":"a\uFFFDb\uFFFDc \u{1F600} ok"}}`);
  });

  it("on a FIFO queue, deduplicates by event id and groups by report id", async () => {
    const url = await queue(true);
    const e = event();
    const publisher = new SqsPublisher({ queueUrl: url, region, endpoint });
    await publisher.publish(e, AbortSignal.timeout(10_000));
    await publisher.publish(e, AbortSignal.timeout(10_000)); // a redelivery: SQS drops it
    const messages = await receive(url, 2, 3_000);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.Attributes).toMatchObject({ MessageDeduplicationId: e.id, MessageGroupId: e.reportId });
  });

  it("throws for a queue that does not exist, so the relay retries", async () => {
    const missing = `${endpoint}/000000000000/${uniqueName("missing")}`;
    await expect(new SqsPublisher({ queueUrl: missing, region, endpoint }).publish(event(), AbortSignal.timeout(10_000))).rejects.toThrow();
  });

  it("delivers every event once per id through the relay after SQS was unreachable", async () => {
    const url = await queue();
    const port = await freePort();
    const down = `http://127.0.0.1:${port}`;
    // A client that gives up quickly while the endpoint is down.
    const client = new SQSClient({ region, endpoint: down, maxAttempts: 1 });
    const publisher = new SqsPublisher({ queueUrl: url.replace(new URL(url).origin, down), client });
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source: "https://shop.example", publishers: [publisher] });
    const options = {
      store,
      publishers: [publisher],
      // Out of reach: how many attempts fit in the outage depends on the machine.
      maxAttempts: 1_000,
      intervalMs: 20,
      backoffBaseMs: 20,
      backoffMaxMs: 100,
      publishTimeoutMs: 3_000,
      logger: silentLogger,
    };
    const first = startEventRelay(options);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = report();
      await store.save(r);
      ids.push(`${r.id}:${REPORT_CREATED}:1`);
    }
    // Wait until the outage has actually been met: every delivery tried and failed at least once.
    const deadline = Date.now() + 10_000;
    while (
      !(raw.outbox.size === 5 && [...raw.outbox.values()].every((d) => d.attempts >= 1 && d.lastError !== null)) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await first.stop();

    const target = new URL(endpoint);
    const proxy = await forward(port, target.hostname, Number(target.port));
    closers.push(proxy.close);
    const second = startEventRelay(options);
    const received = await receive(url, 5);
    await new Promise((r) => setTimeout(r, 300));
    await second.stop();
    received.push(...(await receive(url, 1, 1_500)));
    // Exactly once per id: the bodies are the stored CloudEvents.
    expect(received.map((m) => (JSON.parse(m.Body!) as { id: string }).id).sort()).toEqual([...ids].sort());
  });
});

describe("SNS", () => {
  it("publishes to a topic that fans out to a queue, with attributes for filter policies", async () => {
    const sns = new SNSClient({ region, endpoint });
    const topicArn = (await sns.send(new CreateTopicCommand({ Name: uniqueName("earful") }))).TopicArn!;
    const url = await queue();
    const queueArn = (await sqs().send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["QueueArn"] }))).Attributes!
      .QueueArn!;
    await sns.send(
      new SubscribeCommand({ TopicArn: topicArn, Protocol: "sqs", Endpoint: queueArn, Attributes: { RawMessageDelivery: "true" } }),
    );
    const e = event();
    await new SnsPublisher({ topicArn, region, endpoint }).publish(e, AbortSignal.timeout(10_000));
    const [m] = await receive(url, 1);
    expect(m?.Body).toBe(e.json);
    expect(m?.MessageAttributes?.category?.StringValue).toBe("bug");
    expect(m?.MessageAttributes?.type?.StringValue).toBe(e.type);
  });

  it("on a FIFO topic, deduplicates by event id", async () => {
    const sns = new SNSClient({ region, endpoint });
    const name = `${uniqueName("earful")}.fifo`;
    const topicArn = (await sns.send(new CreateTopicCommand({ Name: name, Attributes: { FifoTopic: "true" } }))).TopicArn!;
    const url = await queue(true);
    const queueArn = (await sqs().send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["QueueArn"] }))).Attributes!
      .QueueArn!;
    await sns.send(
      new SubscribeCommand({ TopicArn: topicArn, Protocol: "sqs", Endpoint: queueArn, Attributes: { RawMessageDelivery: "true" } }),
    );
    const e = event();
    const publisher = new SnsPublisher({ topicArn, region, endpoint });
    await publisher.publish(e, AbortSignal.timeout(10_000));
    await publisher.publish(e, AbortSignal.timeout(10_000));
    expect(await receive(url, 2, 3_000)).toHaveLength(1);
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

async function forward(port: number, host: string, target: number): Promise<{ close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = new Socket();
    upstream.connect(target, host);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on("error", () => {});
      s.on("close", () => sockets.delete(s));
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return {
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}
