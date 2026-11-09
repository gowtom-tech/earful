import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import rhea, { type EventContext, type Message } from "rhea";
import { describe, expect, it } from "vitest";
import { AmqpPublisher, parseServiceBusConnectionString, resolveAddress, serviceBusSasToken, toAmqpMessage } from "../src/index.js";

const created = {
  id: "r1:dev.earful.report.created.v1:1",
  type: "dev.earful.report.created.v1",
  reportId: "r1",
  json: JSON.stringify({ type: "dev.earful.report.created.v1", data: { category: "bug", message: "café" } }),
};
const status = {
  id: "r1:dev.earful.report.status_changed.v1:1",
  type: "dev.earful.report.status_changed.v1",
  reportId: "r1",
  json: JSON.stringify({ type: "dev.earful.report.status_changed.v1", data: { status: "addressed" } }),
};

describe("AMQP message", () => {
  it("is durable, keyed by the event id, with the type as subject and routing properties", () => {
    const m = toAmqpMessage(created);
    expect(m).toMatchObject({
      durable: true,
      message_id: created.id,
      subject: created.type,
      content_type: "application/cloudevents+json; charset=utf-8",
      application_properties: { type: created.type, reportId: "r1", category: "bug" },
    });
    expect(Buffer.from(m.body.content).toString("utf8")).toBe(created.json);
    expect(m.body.typecode).toBe(0x75); // one AMQP data section: the bytes, untouched
  });

  it("leaves category out when the event has none", () => {
    expect(toAmqpMessage(status).application_properties).toEqual({ type: status.type, reportId: "r1" });
  });
});

describe("addresses", () => {
  it("fills {category} and {type}, with none for events without a category", () => {
    expect(resolveAddress("/queues/earful-{category}", created)).toBe("/queues/earful-bug");
    expect(resolveAddress("/queues/earful-{category}", status)).toBe("/queues/earful-none");
    expect(resolveAddress("earful.{type}", status)).toBe("earful.dev.earful.report.status_changed.v1");
    expect(resolveAddress("tasks", created)).toBe("tasks");
  });
});

describe("Service Bus", () => {
  it("parses a connection string, emulator flag included", () => {
    expect(
      parseServiceBusConnectionString(
        "Endpoint=sb://acme.servicebus.windows.net/;SharedAccessKeyName=send;SharedAccessKey=abc=;EntityPath=x",
      ),
    ).toEqual({ host: "acme.servicebus.windows.net", keyName: "send", key: "abc=", emulator: false });
    expect(
      parseServiceBusConnectionString("Endpoint=sb://localhost:56802;SharedAccessKeyName=k;SharedAccessKey=v;UseDevelopmentEmulator=true"),
    ).toEqual({
      host: "localhost",
      port: 56802,
      keyName: "k",
      key: "v",
      emulator: true,
    });
    expect(() => parseServiceBusConnectionString("Endpoint=sb://x")).toThrow(/SharedAccessKey/);
  });

  it("signs a SAS token over the encoded audience and expiry, as Service Bus checks it", () => {
    const audience = "sb://acme.servicebus.windows.net/earful-bug";
    const token = serviceBusSasToken(audience, "send", "secret-key", 1_800_000_000);
    const fields = new URLSearchParams(token.slice("SharedAccessSignature ".length));
    expect(fields.get("sr")).toBe(audience);
    expect(fields.get("se")).toBe("1800000000");
    expect(fields.get("skn")).toBe("send");
    const expected = createHmac("sha256", "secret-key")
      .update(`${encodeURIComponent(audience)}\n1800000000`)
      .digest("base64");
    expect(fields.get("sig")).toBe(expected);
    // The same inputs give the same token in .NET (dotnet/tests/Earful.Tests/AmqpTests.cs).
    expect(token).toBe(
      "SharedAccessSignature sr=sb%3A%2F%2Facme.servicebus.windows.net%2Fearful-bug&sig=x4FxCLq1WtXe9dRB4DT8NS28z8OQm4eKgY9j0EYI%2FEk%3D&se=1800000000&skn=send",
    );
  });
});

describe("AmqpPublisher options", () => {
  it("needs exactly one of url and serviceBusConnectionString, an address, and an amqp url", () => {
    expect(() => new AmqpPublisher({ address: "q" })).toThrow(/either/);
    expect(
      () =>
        new AmqpPublisher({
          address: "q",
          url: "amqp://x",
          serviceBusConnectionString: "Endpoint=sb://x;SharedAccessKeyName=a;SharedAccessKey=b",
        }),
    ).toThrow(/either/);
    expect(() => new AmqpPublisher({ address: "", url: "amqp://x" })).toThrow(/address/);
    expect(() => new AmqpPublisher({ address: "q", url: "http://x" })).toThrow(/amqp/);
  });

  it("defaults its name and never carries the email unless told to", () => {
    const p = new AmqpPublisher({ address: "q", url: "amqp://localhost" });
    expect([p.name, p.includeContactEmail]).toEqual(["amqp", false]);
  });

  it("fails, rather than hangs, when nothing is listening", async () => {
    const p = new AmqpPublisher({ address: "q", url: "amqp://127.0.0.1:1", timeoutMs: 3_000 });
    await expect(p.publish(created, AbortSignal.timeout(5_000))).rejects.toThrow();
    await p.close();
  });
});

/**
 * A stand-in for Service Bus's $cbs node: records the put-token requests and answers each with
 * `status`, and accepts messages sent to any other address.
 */
async function fakeServiceBus(status: number) {
  const container = rhea.create_container();
  const tokens: Message[] = [];
  const sent: Message[] = [];
  container.on("message", (c: EventContext) => {
    if (c.receiver?.target?.address === "$cbs") {
      tokens.push(c.message!);
      // The client's reply receiver has target = its reply address; ours is the sender on that link.
      const reply = c.connection.find_sender((s: { target?: { address?: string } }) => s.target?.address === c.message!.reply_to);
      reply?.send({
        correlation_id: c.message!.message_id,
        application_properties: { "status-code": status, "status-description": status === 200 ? "OK" : "Unauthorized" },
        body: "",
      });
    } else sent.push(c.message!);
  });
  const server = container.listen({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  const port = (server.address() as AddressInfo).port;
  return { port, tokens, sent, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("Service Bus CBS against a fake $cbs node", { timeout: 20_000 }, () => {
  const event = { id: "r1:t:1", type: "t", reportId: "r1", json: "{}" };

  it("puts a SAS token for the entity before sending, then sends", async () => {
    const sb = await fakeServiceBus(200);
    const p = new AmqpPublisher({
      serviceBusConnectionString: `Endpoint=sb://127.0.0.1:${sb.port};SharedAccessKeyName=send;SharedAccessKey=k;UseDevelopmentEmulator=true`,
      address: "earful-bug",
      timeoutMs: 5_000,
    });
    await p.publish(event, AbortSignal.timeout(5_000));
    await p.publish(event, AbortSignal.timeout(5_000));
    await p.close();
    await sb.close();
    expect(sb.tokens).toHaveLength(1); // reused until it nears expiry
    expect(sb.tokens[0]?.application_properties).toEqual({
      operation: "put-token",
      type: "servicebus.windows.net:sastoken",
      name: `sb://127.0.0.1/earful-bug`,
    });
    expect(String(sb.tokens[0]?.body)).toMatch(/^SharedAccessSignature sr=sb%3A%2F%2F127\.0\.0\.1%2Fearful-bug&sig=.+&se=\d+&skn=send$/);
    expect(sb.sent.map((m) => m.message_id)).toEqual([event.id, event.id]);
  });

  it("throws, and sends nothing, when the token is refused", async () => {
    const sb = await fakeServiceBus(401);
    const p = new AmqpPublisher({
      serviceBusConnectionString: `Endpoint=sb://127.0.0.1:${sb.port};SharedAccessKeyName=send;SharedAccessKey=wrong;UseDevelopmentEmulator=true`,
      address: "earful-bug",
      timeoutMs: 5_000,
    });
    await expect(p.publish(event, AbortSignal.timeout(5_000))).rejects.toThrow(/refused the token: 401/);
    await p.close();
    await sb.close();
    expect(sb.sent).toHaveLength(0);
  });
});

/** A broker that refuses every sender, or gives no credit until told to. */
async function fakeBroker(mode: "refuse" | "no-credit") {
  const container = rhea.create_container();
  const sent: Message[] = [];
  const receivers: rhea.Receiver[] = [];
  let closed = 0;
  container.on("receiver_open", (c: EventContext) => {
    if (mode === "refuse") c.receiver!.close({ condition: "amqp:not-found", description: "no such queue" });
    else receivers.push(c.receiver!);
  });
  container.on("message", (c: EventContext) => sent.push(c.message!));
  // The client closing the connection (the socket may linger after the close handshake).
  container.on("connection_close", () => {
    closed += 1;
  });
  const server = container.listen({ port: 0, host: "127.0.0.1", receiver_options: { credit_window: 0 } });
  await new Promise<void>((r) => server.once("listening", () => r()));
  return {
    url: `amqp://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sent,
    receivers,
    closed: () => closed,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const until = async (done: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
};

describe("AMQP connections against a fake broker", { timeout: 20_000 }, () => {
  it("closes a connection it gives up on, rather than leaking it", async () => {
    const broker = await fakeBroker("refuse");
    const p = new AmqpPublisher({ url: broker.url, address: "q", timeoutMs: 3_000 });
    await expect(p.publish(created, AbortSignal.timeout(5_000))).rejects.toThrow(/no such queue/);
    await until(() => broker.closed() === 1);
    expect(broker.closed()).toBe(1);
    await p.close();
    await broker.close();
  });

  it("does not send a message after its publish timed out waiting for credit", async () => {
    const broker = await fakeBroker("no-credit");
    const p = new AmqpPublisher({ url: broker.url, address: "q", timeoutMs: 200 });
    await expect(p.publish(created, AbortSignal.timeout(5_000))).rejects.toThrow();
    // Credit arrives late; then a second publish goes through. Only the second may arrive.
    for (const r of broker.receivers) r.add_credit(10);
    await p.publish(status, AbortSignal.timeout(5_000));
    await until(() => broker.sent.length >= 1);
    await p.close();
    await broker.close();
    expect(broker.sent.map((m) => m.message_id)).toEqual([status.id]);
  });
});
