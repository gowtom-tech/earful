/**
 * Against the Azure Service Bus emulator (docker-compose.test.yml, queues in
 * docker/servicebus/Config.json): Earful signs in per entity with a CBS SAS token, and Microsoft's
 * own client reads the message back.
 */

import { ServiceBusClient } from "@azure/service-bus";
import { REPORT_CREATED, startEventRelay, withEvents } from "@earful-dev/core";
import { MemoryFeedbackStore, silentLogger } from "@earful-dev/core/testing";
import { report, services } from "@earful-dev/test-support";
import { afterAll, describe, expect, it } from "vitest";
import { AmqpPublisher } from "../src/index.js";

const client = new ServiceBusClient(services.serviceBusConnectionString);
const publishers: AmqpPublisher[] = [];
afterAll(async () => {
  for (const p of publishers) await p.close();
  await client.close();
});

async function drain(queue: string, want: number, ms = 15_000) {
  const receiver = client.createReceiver(queue, { receiveMode: "receiveAndDelete" });
  const received = [];
  const deadline = Date.now() + ms;
  while (received.length < want && Date.now() < deadline)
    received.push(...(await receiver.receiveMessages(want, { maxWaitTimeInMs: 1_000 })));
  await receiver.close();
  return received;
}

describe("Azure Service Bus (emulator)", () => {
  it("authorises with a CBS token and delivers the event with its id, type and properties", async () => {
    await drain("earful-bug", 100, 2_000);
    const publisher = new AmqpPublisher({ serviceBusConnectionString: services.serviceBusConnectionString, address: "earful-{category}" });
    publishers.push(publisher);
    const id = crypto.randomUUID();
    const event = {
      id: `${id}:${REPORT_CREATED}:1`,
      type: REPORT_CREATED,
      reportId: id,
      json: JSON.stringify({ type: REPORT_CREATED, data: { reportId: id, category: "bug" } }),
    };
    await publisher.publish(event, AbortSignal.timeout(15_000));
    const [m] = await drain("earful-bug", 1);
    expect(m?.messageId).toBe(event.id);
    expect(m?.subject).toBe(event.type);
    expect(m?.contentType).toBe("application/cloudevents+json; charset=utf-8");
    expect(m?.applicationProperties).toEqual({ type: event.type, reportId: id, category: "bug" });
    // The SDK parses JSON bodies; the raw message shows one data section holding the exact bytes.
    const raw = (m as unknown as { _rawAmqpMessage: { bodyType: string; body: Uint8Array | { content: Uint8Array } } })._rawAmqpMessage;
    expect(raw.bodyType).toBe("data");
    const bytes = raw.body instanceof Uint8Array ? raw.body : raw.body.content;
    expect(Buffer.from(bytes).toString("utf8")).toBe(event.json);
  });

  // The emulator accepts any key, so a refused token is tested against a fake $cbs (amqp.test.ts).
  it("throws for a queue that does not exist, so the relay retries", async () => {
    const publisher = new AmqpPublisher({
      serviceBusConnectionString: services.serviceBusConnectionString,
      address: "earful-missing",
      timeoutMs: 8_000,
    });
    publishers.push(publisher);
    await expect(publisher.publish({ id: "x:t:1", type: "t", reportId: "x", json: "{}" }, AbortSignal.timeout(10_000))).rejects.toThrow();
  });

  it("delivers every report's event once through the relay", async () => {
    await drain("earful-relay", 100, 2_000);
    const publisher = new AmqpPublisher({ serviceBusConnectionString: services.serviceBusConnectionString, address: "earful-relay" });
    publishers.push(publisher);
    const store = withEvents(new MemoryFeedbackStore(), { source: "https://shop.example", publishers: [publisher] });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = report();
      await store.save(r);
      ids.push(`${r.id}:${REPORT_CREATED}:1`);
    }
    // A short backoff: with the default (3 minutes) one transient failure would outlast the test.
    const relay = startEventRelay({
      store,
      publishers: [publisher],
      intervalMs: 20,
      backoffBaseMs: 20,
      backoffMaxMs: 100,
      maxAttempts: 1_000,
      logger: silentLogger,
    });
    const received = await drain("earful-relay", 3);
    await relay.stop();
    expect(received.map((m) => m.messageId).sort()).toEqual(ids.sort());
  });
});
