/**
 * End to end against real brokers: RabbitMQ 4 and ActiveMQ Artemis over AMQP 1.0. Each test reads
 * the message back with an independent rhea receiver and checks what a consumer sees.
 */
import { createServer, type Server, Socket } from "node:net";
import { type OutboxEvent, REPORT_CREATED, startEventRelay, withEvents } from "@earful-dev/core";
import { MemoryFeedbackStore, silentLogger } from "@earful-dev/core/testing";
import { report, services, uniqueName } from "@earful-dev/test-support";
import rhea, { type Connection, type Message } from "rhea";
import { afterAll, describe, expect, it } from "vitest";
import { AmqpPublisher } from "../src/index.js";

const opened: { close(): unknown }[] = [];
afterAll(async () => {
  for (const o of opened) await o.close();
});

function event(category = "bug"): OutboxEvent {
  const id = crypto.randomUUID();
  return {
    id: `${id}:${REPORT_CREATED}:1`,
    type: REPORT_CREATED,
    reportId: id,
    json: JSON.stringify({ type: REPORT_CREATED, data: { reportId: id, category, message: "café ☕" } }),
  };
}

/** A consumer on its own connection, collecting messages from `address`. */
async function consume(url: string, address: string, capabilities: string[] = []) {
  const u = new URL(url);
  const connection: Connection = rhea.create_container().connect({
    host: u.hostname,
    port: Number(u.port),
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    reconnect: false,
  });
  opened.push({ close: () => connection.close() });
  const messages: Message[] = [];
  await new Promise<void>((resolve, reject) => {
    const receiver = connection.open_receiver({ source: { address, capabilities }, autoaccept: true });
    receiver.once("receiver_open", () => resolve());
    receiver.once("receiver_error", () => reject(receiver.error));
    connection.once("disconnected", (c) => reject(c.error));
  });
  connection.on("message", (c) => messages.push(c.message!));
  return messages;
}

const until = async (done: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
};

/** RabbitMQ 4 needs the queue to exist before AMQP 1.0 can address it as /queues/<name>. */
async function rabbitQueue(name: string) {
  const u = new URL(services.rabbitmqManagementUrl);
  const response = await fetch(`${u.protocol}//${u.host}/api/queues/%2F/${name}`, {
    method: "PUT",
    headers: {
      authorization: `Basic ${btoa(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ durable: true, arguments: { "x-queue-type": "quorum" } }),
  });
  expect(response.status).toBeLessThan(300);
}

function expectEarfulMessage(m: Message | undefined, e: OutboxEvent) {
  expect(m?.message_id).toBe(e.id);
  expect(m?.subject).toBe(e.type);
  expect(m?.durable).toBe(true);
  expect(String(m?.content_type)).toBe("application/cloudevents+json; charset=utf-8");
  expect(m?.application_properties).toEqual({ type: e.type, reportId: e.reportId, category: "bug" });
  const body = m?.body as { content?: Buffer } | Buffer;
  expect(Buffer.from(Buffer.isBuffer(body) ? body : (body.content ?? [])).toString("utf8")).toBe(e.json);
}

describe("RabbitMQ 4", () => {
  it("delivers a durable, settled message with the event id, type and routing properties", async () => {
    const queue = uniqueName("earful_bug");
    await rabbitQueue(queue);
    const messages = await consume(services.rabbitmqUrl, `/queues/${queue}`);
    const publisher = new AmqpPublisher({ url: services.rabbitmqUrl, address: `/queues/${queue.replace("bug", "{category}")}` });
    opened.push(publisher);
    const e = event("bug");
    await publisher.publish(e, AbortSignal.timeout(10_000));
    await until(() => messages.length > 0);
    expectEarfulMessage(messages[0], e);
  });

  it("throws when the address does not exist, so the relay retries", async () => {
    const publisher = new AmqpPublisher({ url: services.rabbitmqUrl, address: `/queues/${uniqueName("missing")}`, timeoutMs: 5_000 });
    opened.push(publisher);
    await expect(publisher.publish(event(), AbortSignal.timeout(10_000))).rejects.toThrow();
  });

  it("refuses wrong credentials", async () => {
    const wrong = services.rabbitmqUrl.replace("earful:earful", "earful:wrong");
    const publisher = new AmqpPublisher({ url: wrong, address: "/queues/x", timeoutMs: 5_000 });
    opened.push(publisher);
    await expect(publisher.publish(event(), AbortSignal.timeout(10_000))).rejects.toThrow();
  });

  it("delivers every event once per id through the relay after the broker was down", async () => {
    const queue = uniqueName("earful_relay");
    await rabbitQueue(queue);
    const messages = await consume(services.rabbitmqUrl, `/queues/${queue}`);
    const broker = new URL(services.rabbitmqUrl);

    // The publisher talks to a port where, at first, nothing listens: the broker is down.
    const port = await freePort();
    const publisher = new AmqpPublisher({ url: `amqp://earful:earful@127.0.0.1:${port}`, address: `/queues/${queue}`, timeoutMs: 2_000 });
    opened.push(publisher);
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source: "https://shop.example", publishers: [publisher] });
    // maxAttempts is out of reach: how many attempts fit in the outage depends on the machine.
    const relayOptions = {
      store,
      publishers: [publisher],
      intervalMs: 20,
      backoffBaseMs: 20,
      backoffMaxMs: 100,
      maxAttempts: 1_000,
      logger: silentLogger,
    };
    const first = startEventRelay(relayOptions);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = report();
      await store.save(r);
      ids.push(`${r.id}:${REPORT_CREATED}:1`);
    }
    // Wait until the outage has actually been met: every delivery tried and failed at least once.
    await until(() => raw.outbox.size === 5 && [...raw.outbox.values()].every((d) => d.attempts >= 1 && d.lastError !== null));
    await first.stop();
    expect(messages).toHaveLength(0);

    // The broker comes up (a proxy to it starts listening), and a new relay starts.
    const proxy = await forward(port, broker.hostname, Number(broker.port));
    opened.push(proxy);
    const second = startEventRelay(relayOptions);
    await until(() => messages.length >= 5);
    await new Promise((r) => setTimeout(r, 300));
    await second.stop();

    expect(messages.map((m) => m.message_id).sort()).toEqual([...ids].sort());
  });
});

describe("ActiveMQ Artemis", () => {
  it("delivers a durable, settled message with the event id, type and routing properties", async () => {
    const queue = uniqueName("earful.bug");
    // Artemis creates the address on first attach; a "queue" capability makes it anycast.
    const messages = await consume(services.artemisUrl, queue, ["queue"]);
    const publisher = new AmqpPublisher({ url: services.artemisUrl, address: queue.replace("bug", "{category}") });
    opened.push(publisher);
    const e = event("bug");
    await publisher.publish(e, AbortSignal.timeout(10_000));
    await until(() => messages.length > 0);
    expectEarfulMessage(messages[0], e);
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/** A TCP proxy from `port` to the broker: "the broker comes up". */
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
