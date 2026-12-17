/**
 * Report events as signed webhooks: each event is POSTed as a CloudEvent (structured JSON) and
 * signed per the Standard Webhooks spec (https://www.standardwebhooks.com/), so n8n, Zapier, agent
 * runners and your own endpoints can check it came from you. Any 2xx counts as delivered; anything
 * else, a redirect or a timeout is retried by the relay.
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import type { EventPublisher, OutboxEvent } from "@earful-dev/core";

/** Settings of `WebhookPublisher`. @experimental */
export interface WebhookPublisherOptions {
  /** Where to POST. Must be http or https. */
  url: string;
  /** The signing secret, `whsec_` followed by 24 to 64 bytes of base64. Share it only with the receiver. */
  secret: string;
  /** Deliveries are recorded under this name; keep it stable. Default "webhook". */
  name?: string;
  /** Carry the reply email (e.g. for a support desk). Default false (docs/events.md#privacy). */
  includeContactEmail?: boolean;
  /** Per-request time limit in milliseconds. Default 10 000. */
  timeoutMs?: number;
  /** For tests or proxies. Default: the global fetch. */
  fetch?: typeof fetch;
  /** For tests. */
  now?: () => Date;
}

const encoder = new TextEncoder();

function secretBytes(secret: string): Uint8Array<ArrayBuffer> {
  const base64 = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new TypeError("The webhook secret must be whsec_ followed by base64.");
  const binary = atob(base64);
  if (binary.length < 24 || binary.length > 64) throw new TypeError("The webhook secret must be 24 to 64 bytes.");
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

const keys = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", secretBytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    keys.set(secret, key);
  }
  return key;
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/**
 * The `webhook-signature` value for one message: `v1,` and the base64 HMAC-SHA256 of
 * `{id}.{timestamp}.{body}`.
 *
 * @experimental
 */
export async function signWebhook(secret: string, id: string, timestampSeconds: number, body: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(`${id}.${timestampSeconds}.${body}`));
  return `v1,${toBase64(mac)}`;
}

/** Thrown by `verifyWebhook` when a request is not a genuine, recent webhook. @experimental */
export class WebhookVerificationError extends Error {
  override name = "WebhookVerificationError";
}

/** Settings of `verifyWebhook`. @experimental */
export interface VerifyOptions {
  /** How far the timestamp may be from now, in seconds. Default 300. */
  toleranceSeconds?: number;
  /** For tests. */
  now?: () => Date;
}

/** Header lookup: a `Headers`, or a plain object with lower-case names. */
export type HeaderSource = Headers | Record<string, string | string[] | undefined>;

function header(headers: HeaderSource, name: string): string | null {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name);
  const value = (headers as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
}

function equalInConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * For receivers: checks a request's Standard Webhooks headers against the **raw** body (verify
 * before parsing it) and returns the parsed body. Throws `WebhookVerificationError` when the
 * signature is wrong, a header is missing, or the timestamp is more than five minutes away.
 * Deliveries are at least once: deduplicate by the `webhook-id` (the event id).
 *
 * @experimental
 */
export async function verifyWebhook<T = unknown>(
  secret: string,
  headers: HeaderSource,
  body: string,
  options: VerifyOptions = {},
): Promise<T> {
  const id = header(headers, "webhook-id");
  const timestamp = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");
  if (!id || !timestamp || !signatures) throw new WebhookVerificationError("Missing webhook-id, webhook-timestamp or webhook-signature.");
  if (!/^\d+$/.test(timestamp)) throw new WebhookVerificationError("webhook-timestamp is not a number.");
  const seconds = Number(timestamp);
  const now = (options.now?.() ?? new Date()).getTime() / 1000;
  if (Math.abs(now - seconds) > (options.toleranceSeconds ?? 300))
    throw new WebhookVerificationError("webhook-timestamp is too far from now.");
  const expected = await signWebhook(secret, id, seconds, body);
  if (!signatures.split(" ").some((s) => equalInConstantTime(s, expected)))
    throw new WebhookVerificationError("No matching webhook-signature.");
  return JSON.parse(body) as T;
}

/**
 * POSTs each event to one URL, signed. Throws (so the relay retries) on any answer that is not
 * 2xx, on a redirect, and on a timeout.
 *
 * @experimental
 */
export class WebhookPublisher implements EventPublisher {
  readonly name: string;
  readonly includeContactEmail: boolean;
  private readonly url: string;
  private readonly secret: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;
  private readonly now: () => Date;

  constructor(options: WebhookPublisherOptions) {
    const url = new URL(options.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("The webhook URL must be http or https.");
    // fetch refuses such a URL on every send, with an error that quotes it, password and all, into
    // the logs and the outbox. The message here does not repeat it.
    if (url.username || url.password)
      throw new TypeError("The webhook URL must not contain credentials; the receiver checks the signature instead.");
    secretBytes(options.secret);
    this.url = url.href;
    this.secret = options.secret;
    this.name = options.name ?? "webhook";
    this.includeContactEmail = options.includeContactEmail ?? false;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  async publish(event: OutboxEvent, signal: AbortSignal): Promise<void> {
    const timestamp = Math.floor(this.now().getTime() / 1000);
    const response = await this.fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/cloudevents+json; charset=utf-8",
        "webhook-id": event.id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(this.secret, event.id, timestamp, event.json),
      },
      body: event.json,
      // A redirect is not a delivery, and following one would send the event somewhere unconfigured.
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
    });
    // The body is not needed; release the connection.
    await response.body?.cancel().catch(() => {});
    if (response.status < 200 || response.status > 299) throw new Error(`webhook ${this.name} answered ${response.status}`);
  }
}
