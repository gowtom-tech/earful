import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { relayOnce, withEvents } from "@earful-dev/core";
import { MemoryFeedbackStore } from "@earful-dev/core/testing";
import { report } from "@earful-dev/test-support";
import { afterEach, describe, expect, it } from "vitest";
import { signWebhook, verifyWebhook, WebhookPublisher, WebhookVerificationError } from "../src/index.js";

// The test vector the Standard Webhooks reference libraries use.
const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const id = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const timestamp = 1614265330;
const body = '{"test": 2432232314}';
const signature = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";
const at = (seconds: number) => () => new Date(seconds * 1000);
const headers = (over: Record<string, string | undefined> = {}) => ({
  "webhook-id": id,
  "webhook-timestamp": String(timestamp),
  "webhook-signature": signature,
  ...over,
});

describe("Standard Webhooks signing", () => {
  it("signs the spec test vector, with or without the whsec_ prefix", async () => {
    expect(await signWebhook(secret, id, timestamp, body)).toBe(signature);
    expect(await signWebhook(secret.slice(6), id, timestamp, body)).toBe(signature);
  });

  it("verifies the spec test vector and returns the parsed body", async () => {
    expect(await verifyWebhook(secret, headers(), body, { now: at(timestamp) })).toEqual({ test: 2432232314 });
    expect(await verifyWebhook(secret, new Headers(headers()), body, { now: at(timestamp) })).toEqual({ test: 2432232314 });
  });

  it("accepts any one valid signature among several", async () => {
    await verifyWebhook(secret, headers({ "webhook-signature": `v1,Zm9v ${signature} v2,bar` }), body, { now: at(timestamp) });
  });

  it.each([
    ["a tampered body", headers(), '{"test": 2432232315}', timestamp],
    ["a wrong signature", headers({ "webhook-signature": "v1,Zm9vYmFy" }), body, timestamp],
    ["a signature with trailing characters", headers({ "webhook-signature": `${signature}x` }), body, timestamp],
    ["a truncated signature", headers({ "webhook-signature": signature.slice(0, -1) }), body, timestamp],
    ["no id", headers({ "webhook-id": undefined }), body, timestamp],
    ["no timestamp", headers({ "webhook-timestamp": undefined }), body, timestamp],
    ["no signature", headers({ "webhook-signature": undefined }), body, timestamp],
    ["an old timestamp", headers(), body, timestamp + 301],
    ["a future timestamp", headers(), body, timestamp - 301],
    ["a timestamp that is not a number", headers({ "webhook-timestamp": "soon" }), body, timestamp],
  ])("refuses %s", async (_what, h, b, now) => {
    await expect(verifyWebhook(secret, h, b, { now: at(now) })).rejects.toBeInstanceOf(WebhookVerificationError);
  });

  it("reports missing headers explicitly for each required header", async () => {
    for (const key of ["webhook-id", "webhook-timestamp", "webhook-signature"] as const) {
      await expect(verifyWebhook(secret, headers({ [key]: undefined }), body, { now: at(timestamp) })).rejects.toThrow(
        /Missing webhook-id/,
      );
    }
  });

  it("takes a custom tolerance", async () => {
    await verifyWebhook(secret, headers(), body, { now: at(timestamp + 540), toleranceSeconds: 600 });
  });

  it("refuses a bad secret", async () => {
    const exact64 = `whsec_${Buffer.alloc(64, 1).toString("base64")}`;
    const over64 = `whsec_${Buffer.alloc(65, 1).toString("base64")}`;
    await expect(signWebhook(exact64, id, timestamp, body)).resolves.toMatch(/^v1,/);
    await expect(signWebhook(over64, id, timestamp, body)).rejects.toThrow(/24 to 64/);
    await expect(signWebhook("whsec_not base64!", id, timestamp, body)).rejects.toThrow(TypeError);
    await expect(signWebhook(`whsec_!${secret.slice(6)}`, id, timestamp, body)).rejects.toThrow(TypeError);
    await expect(signWebhook("whsec_c2hvcnQ=", id, timestamp, body)).rejects.toThrow(/24 to 64/);
    expect(() => new WebhookPublisher({ url: "https://x/", secret: "whsec_c2hvcnQ=" })).toThrow();
    expect(() => new WebhookPublisher({ url: "ftp://x/", secret })).toThrow(/http/);
  });

  it("refuses credentials in the URL, without repeating them", () => {
    for (const url of [
      "https://user:hunter2-secret@example.com/hook",
      "https://user@example.com/hook",
      "https://:hunter2-secret@example.com/",
    ]) {
      let error: unknown;
      try {
        new WebhookPublisher({ url, secret });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toMatch(/credentials/);
      expect(String((error as Error).message)).not.toMatch(/hunter2|user/);
    }
  });
});

type Received = { headers: IncomingMessage["headers"]; body: string };
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** A local receiver that answers with the given statuses in turn (the last one repeats). */
async function receiver(statuses: number[], delayMs = 0) {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body: data });
      setTimeout(() => {
        res.statusCode = statuses[Math.min(received.length - 1, statuses.length - 1)] ?? 200;
        if (res.statusCode === 302) res.setHeader("location", "https://elsewhere.example/");
        res.end("ok");
      }, delayMs).unref();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, received };
}

const event = {
  id: "r1:dev.earful.report.created.v1:1",
  type: "dev.earful.report.created.v1",
  reportId: "r1",
  json: '{"message":"café ☕"}',
};

describe("WebhookPublisher", () => {
  it("POSTs the event bytes as a CloudEvent, signed so the receiver can verify them", async () => {
    const { url, received } = await receiver([204]);
    const now = at(1_800_000_000);
    await new WebhookPublisher({ url, secret, now }).publish(event, AbortSignal.timeout(5000));
    const [r] = received;
    expect(r?.body).toBe(event.json);
    expect(r?.headers["content-type"]).toBe("application/cloudevents+json; charset=utf-8");
    expect(r?.headers["webhook-id"]).toBe(event.id);
    expect(r?.headers["webhook-timestamp"]).toBe("1800000000");
    expect(await verifyWebhook(secret, r!.headers as Record<string, string>, r!.body, { now })).toEqual({ message: "café ☕" });
  });

  it("throws on anything but 2xx, a redirect included", async () => {
    for (const status of [500, 404, 302]) {
      const { url } = await receiver([status]);
      await expect(new WebhookPublisher({ url, secret }).publish(event, AbortSignal.timeout(5000))).rejects.toThrow(String(status));
      await close?.();
      close = undefined;
    }
  });

  it("gives up after the timeout", async () => {
    // The receiver never answers, so only the publisher's own timeout can end the request.
    const { url } = await receiver([200], 60 * 60 * 1000);
    const error = await new WebhookPublisher({ url, secret, timeoutMs: 100 })
      .publish(event, new AbortController().signal)
      .catch((e: unknown) => e);
    expect((error as Error).name).toBe("TimeoutError");
  });

  it("defaults its name to webhook and never carries the email unless told to", () => {
    const p = new WebhookPublisher({ url: "https://x/", secret });
    expect([p.name, p.includeContactEmail]).toEqual(["webhook", false]);
    expect(new WebhookPublisher({ url: "https://x/", secret, name: "desk", includeContactEmail: true }).includeContactEmail).toBe(true);
  });

  it("is retried by the relay after a 500 and delivered, with the same id and bytes, on the 200", async () => {
    const { url, received } = await receiver([500, 200]);
    let t = Date.parse("2026-11-08T10:00:00Z");
    const now = () => new Date(t);
    const hook = new WebhookPublisher({ url, secret, name: "agent", now });
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source: "https://shop.example", publishers: [hook], now });
    await store.save(report());
    const opts = { store, publishers: [hook], now, backoffBaseMs: 10_000, logger: { info() {}, warn() {} } };
    expect((await relayOnce(opts)).agent).toMatchObject({ failed: 1 });
    t += 10_000;
    expect((await relayOnce(opts)).agent).toMatchObject({ delivered: 1 });
    t += 3_600_000;
    expect((await relayOnce(opts)).agent).toMatchObject({ claimed: 0 });
    expect(received).toHaveLength(2);
    expect(received[1]?.headers["webhook-id"]).toBe(received[0]?.headers["webhook-id"]);
    expect(received[1]?.body).toBe([...raw.outbox.values()][0]?.payload);
  });
});
