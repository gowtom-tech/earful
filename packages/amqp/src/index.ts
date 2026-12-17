/**
 * Report events over AMQP 1.0: each event is a durable message, sent settled (the broker accepts it
 * before the relay counts it delivered), to RabbitMQ 4+, Azure Service Bus, ActiveMQ Artemis or
 * Amazon MQ. On rhea.
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import { createHmac, randomUUID } from "node:crypto";
import type { EventPublisher, OutboxEvent } from "@earful-dev/core";
import rhea, {
  type Connection,
  type ConnectionOptions,
  type Delivery,
  type EventContext,
  type Message,
  type Receiver,
  type Sender,
} from "rhea";

/** Settings of `AmqpPublisher`. Give `url` or `serviceBusConnectionString`. @experimental */
export interface AmqpPublisherOptions {
  /**
   * `amqp://user:password@host:5672` or `amqps://...`. With a user and password it signs in with
   * SASL PLAIN; with neither, SASL ANONYMOUS.
   */
  url?: string;
  /**
   * Azure Service Bus: `Endpoint=sb://<namespace>.servicebus.windows.net/;SharedAccessKeyName=...;SharedAccessKey=...`
   * (the emulator's adds `UseDevelopmentEmulator=true`). Signs in with a CBS SAS token per entity,
   * renewed before it expires.
   */
  serviceBusConnectionString?: string;
  /**
   * Where to send: a queue or topic. `{category}` becomes the report's category (or `none` for
   * events without one, such as status changes) and `{type}` the event type, e.g.
   * `/queues/earful-{category}` on RabbitMQ 4, `earful-{category}` on Service Bus.
   */
  address: string;
  /** Deliveries are recorded under this name; keep it stable. Default "amqp". */
  name?: string;
  /** Carry the reply email. Default false (docs/events.md#privacy). */
  includeContactEmail?: boolean;
  /** Per-send time limit in milliseconds, connecting included. Default 10 000. */
  timeoutMs?: number;
  /** How long each Service Bus SAS token lasts, in seconds. Default 3 600. */
  tokenLifetimeSeconds?: number;
  /** Extra rhea connection options (TLS certificates, a container id...). */
  connectionOptions?: Partial<ConnectionOptions>;
}

const CONTENT_TYPE = "application/cloudevents+json; charset=utf-8";

/** Fills `{category}` and `{type}` in an address. @experimental */
export function resolveAddress(template: string, event: OutboxEvent): string {
  return template.replaceAll("{category}", categoryOf(event) ?? "none").replaceAll("{type}", event.type);
}

function categoryOf(event: OutboxEvent): string | undefined {
  try {
    const category = (JSON.parse(event.json) as { data?: { category?: unknown } }).data?.category;
    return typeof category === "string" ? category : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The AMQP message for an event: durable, `message-id` = the event id (the idempotency key),
 * `subject` = the event type, the CloudEvent in one data section, and `type`, `reportId` and
 * `category` as application properties for routing and filters.
 *
 * @experimental
 */
export function toAmqpMessage(event: OutboxEvent): Message {
  const properties: Record<string, string> = { type: event.type, reportId: event.reportId };
  const category = categoryOf(event);
  if (category !== undefined) properties.category = category;
  return {
    durable: true,
    message_id: event.id,
    subject: event.type,
    content_type: CONTENT_TYPE,
    application_properties: properties,
    body: rhea.message.data_section(Buffer.from(event.json, "utf8")),
  };
}

/** The parts of a Service Bus connection string Earful uses. @internal */
export interface ServiceBusSettings {
  host: string;
  /** Only when the endpoint names one (the emulator on another port). */
  port?: number;
  keyName: string;
  key: string;
  emulator: boolean;
}

/** Parses a Service Bus connection string. @internal */
export function parseServiceBusConnectionString(connectionString: string): ServiceBusSettings {
  const parts = new Map<string, string>();
  for (const part of connectionString.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) parts.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim());
  }
  const endpoint = parts.get("endpoint");
  const keyName = parts.get("sharedaccesskeyname");
  const key = parts.get("sharedaccesskey");
  if (!endpoint || !keyName || !key)
    throw new TypeError("The Service Bus connection string needs Endpoint, SharedAccessKeyName and SharedAccessKey.");
  const url = new URL(endpoint);
  const settings: ServiceBusSettings = {
    host: url.hostname,
    keyName,
    key,
    emulator: parts.get("usedevelopmentemulator")?.toLowerCase() === "true",
  };
  if (url.port) settings.port = Number(url.port);
  return settings;
}

/**
 * A Service Bus shared access signature for `audience`, valid until `expiresAt` (Unix seconds):
 * `SharedAccessSignature sr=<audience>&sig=<HMAC-SHA256 of "<audience>\n<expiry>">&se=<expiry>&skn=<key name>`,
 * with the audience URL-encoded. The .NET Earful.Amqp writes the same token.
 *
 * @experimental
 */
export function serviceBusSasToken(audience: string, keyName: string, key: string, expiresAt: number): string {
  const resource = encodeURIComponent(audience);
  const signature = createHmac("sha256", key).update(`${resource}\n${expiresAt}`).digest("base64");
  return `SharedAccessSignature sr=${resource}&sig=${encodeURIComponent(signature)}&se=${expiresAt}&skn=${encodeURIComponent(keyName)}`;
}

interface Pending {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface Session {
  connection: Connection;
  opened: Promise<void>;
  senders: Map<string, Promise<Sender>>;
  tokens: Map<string, { expiresAt: number; put?: Promise<void> }>;
  cbs?: Promise<{ sender: Sender; receiver: Receiver; replyTo: string }>;
  cbsReplies: Map<string, Pending>;
  deliveries: Map<Delivery, Pending>;
  /** Waits for credit, so a lost session can end them. */
  waiters: Set<(error: Error) => void>;
  /** Ends the session: rejects what waits on it and closes the connection. */
  fail: (error: Error) => void;
  failed?: Error;
}

/**
 * Publishes each event as a durable AMQP 1.0 message and waits for the broker to accept it. A
 * rejected, released or modified message, a lost connection or a timeout throws, so the relay
 * retries. One connection is opened on first use and reopened after it is lost. Call `close()` on
 * shutdown.
 *
 * @experimental
 */
export class AmqpPublisher implements EventPublisher {
  readonly name: string;
  readonly includeContactEmail: boolean;
  private readonly address: string;
  private readonly timeoutMs: number;
  private readonly tokenLifetimeSeconds: number;
  private readonly connectOptions: ConnectionOptions;
  private readonly serviceBus?: ServiceBusSettings;
  private readonly container = rhea.create_container({ id: `earful-${randomUUID()}` });
  private session?: Session;

  constructor(options: AmqpPublisherOptions) {
    if (!options.address) throw new TypeError("An AMQP publisher needs an address (a queue or topic).");
    if (!!options.url === !!options.serviceBusConnectionString)
      throw new TypeError("Give an AMQP publisher either url or serviceBusConnectionString.");
    this.name = options.name ?? "amqp";
    this.includeContactEmail = options.includeContactEmail ?? false;
    this.address = options.address;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.tokenLifetimeSeconds = options.tokenLifetimeSeconds ?? 3_600;
    if (options.serviceBusConnectionString) {
      this.serviceBus = parseServiceBusConnectionString(options.serviceBusConnectionString);
      const tls = !this.serviceBus.emulator;
      this.connectOptions = {
        host: this.serviceBus.host,
        hostname: this.serviceBus.host,
        port: this.serviceBus.port ?? (tls ? 5671 : 5672),
        transport: tls ? "tls" : "tcp",
        // CBS: the connection is anonymous; each entity is authorised by its own token.
        username: "anonymous",
        ...(tls ? { servername: this.serviceBus.host } : {}),
      } as ConnectionOptions;
    } else {
      const url = new URL(options.url!);
      if (url.protocol !== "amqp:" && url.protocol !== "amqps:") throw new TypeError("The AMQP url must start with amqp:// or amqps://.");
      const tls = url.protocol === "amqps:";
      const username = decodeURIComponent(url.username);
      this.connectOptions = {
        host: url.hostname,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : tls ? 5671 : 5672,
        transport: tls ? "tls" : "tcp",
        ...(username ? { username, password: decodeURIComponent(url.password) } : { username: "anonymous" }),
        ...(tls ? { servername: url.hostname } : {}),
      } as ConnectionOptions;
    }
    this.connectOptions = { ...this.connectOptions, reconnect: false, ...options.connectionOptions } as ConnectionOptions;
  }

  async publish(event: OutboxEvent, signal: AbortSignal): Promise<void> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    const address = resolveAddress(this.address, event);
    try {
      await this.withDeadline(deadline, async () => {
        const session = await this.open();
        if (this.serviceBus) await this.authorise(session, address);
        const sender = await this.sender(session, address);
        await this.send(session, sender, toAmqpMessage(event), deadline);
      });
    } catch (error) {
      // A connection that never opened (a broker that accepts TCP but does not answer) is dropped,
      // so the next attempt starts afresh rather than wait on it.
      const session = this.session;
      if (session && !session.connection.is_open()) {
        this.session = undefined;
        session.failed ??= error instanceof Error ? error : new Error(String(error));
        session.connection.close();
      }
      throw error;
    }
  }

  /** Closes the connection. A later publish opens a new one. */
  async close(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (!session || session.connection.is_closed()) return;
    await new Promise<void>((resolve) => {
      session.connection.once("connection_close", () => resolve());
      session.connection.once("disconnected", () => resolve());
      session.connection.close();
      setTimeout(resolve, 2_000).unref();
    });
  }

  private async withDeadline(signal: AbortSignal, work: () => Promise<void>): Promise<void> {
    if (signal.aborted) throw signal.reason;
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([work(), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private open(): Promise<Session> {
    if (this.session && !this.session.failed) return this.session.opened.then(() => this.session!);
    const connection = this.container.connect(this.connectOptions);
    const session: Session = {
      connection,
      opened: Promise.resolve(),
      senders: new Map(),
      tokens: new Map(),
      cbsReplies: new Map(),
      deliveries: new Map(),
      waiters: new Set(),
      fail: () => {},
    };
    const fail = (error: Error) => {
      if (session.failed) return;
      session.failed = error;
      if (this.session === session) this.session = undefined;
      for (const p of [...session.deliveries.values(), ...session.cbsReplies.values()]) p.reject(error);
      for (const stop of session.waiters) stop(error);
      session.deliveries.clear();
      session.cbsReplies.clear();
      session.waiters.clear();
      // The next publish opens a new connection; this one must not stay open beside it.
      if (!connection.is_closed()) connection.close();
    };
    session.fail = fail;
    session.opened = new Promise<void>((resolve, reject) => {
      connection.once("connection_open", () => resolve());
      const lost = (context: EventContext) => {
        const error = toError(context.error ?? context.connection.error, "the AMQP connection was lost");
        fail(error);
        reject(error);
      };
      connection.on("disconnected", lost);
      connection.on("error", lost);
      connection.on("connection_error", lost);
      connection.on("connection_close", lost);
    });
    // Settled sends: the outcome of each delivery decides.
    const settle = (context: EventContext, error?: Error) => {
      const pending = context.delivery ? session.deliveries.get(context.delivery) : undefined;
      if (!pending || !context.delivery) return;
      session.deliveries.delete(context.delivery);
      if (error) pending.reject(error);
      else pending.resolve();
    };
    connection.on("accepted", (c: EventContext) => settle(c));
    connection.on("rejected", (c: EventContext) => settle(c, toError(c.delivery?.remote_state?.error, "the broker rejected the message")));
    connection.on("released", (c: EventContext) => settle(c, new Error("the broker released the message")));
    connection.on("modified", (c: EventContext) => settle(c, new Error("the broker did not accept the message (modified)")));
    connection.on("sender_error", (c: EventContext) => fail(toError(c.sender?.error, "the AMQP sender was closed")));
    connection.on("receiver_error", (c: EventContext) => fail(toError(c.receiver?.error, "the AMQP receiver was closed")));
    connection.on("message", (c: EventContext) => {
      const id = String(c.message?.correlation_id ?? "");
      const pending = session.cbsReplies.get(id);
      if (!pending) return;
      session.cbsReplies.delete(id);
      const status = Number(c.message?.application_properties?.["status-code"]);
      if (status === 200 || status === 202) pending.resolve();
      else
        pending.reject(
          new Error(`Service Bus refused the token: ${status} ${c.message?.application_properties?.["status-description"] ?? ""}`.trim()),
        );
    });
    this.session = session;
    return session.opened.then(() => session);
  }

  private sender(session: Session, address: string): Promise<Sender> {
    let sender = session.senders.get(address);
    if (!sender) {
      sender = new Promise<Sender>((resolve, reject) => {
        const link = session.connection.open_sender({ target: { address }, autosettle: true });
        link.once("sender_open", () => resolve(link));
        // An error on the link (before or after it opened) stops at the link in rhea, so the
        // session's own handler never sees it: end the session here, closing its connection.
        link.on("sender_error", (c: EventContext) => {
          const error = toError(c.sender?.error, `the AMQP sender to ${address} was closed`);
          session.senders.delete(address);
          reject(error);
          session.fail(error);
        });
      });
      session.senders.set(address, sender);
      sender.catch(() => session.senders.delete(address));
    }
    return sender;
  }

  private async send(session: Session, sender: Sender, message: Message, signal: AbortSignal): Promise<void> {
    if (!sender.sendable()) {
      // Wait for credit only as long as the publish may run: a message sent after the relay gave up
      // on it would arrive as a duplicate of the retry.
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          sender.removeListener("sendable", onSendable);
          signal.removeEventListener("abort", onAbort);
          session.waiters.delete(onLost);
        };
        const onSendable = () => {
          done();
          resolve();
        };
        const onAbort = () => {
          done();
          reject(signal.reason ?? new Error("aborted"));
        };
        const onLost = (error: Error) => {
          done();
          reject(error);
        };
        sender.once("sendable", onSendable);
        signal.addEventListener("abort", onAbort, { once: true });
        session.waiters.add(onLost);
      });
    }
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new Error("aborted"));
      if (session.failed) return reject(session.failed);
      session.deliveries.set(sender.send(message), { resolve, reject });
    });
  }

  /** Puts a CBS token for the entity on the connection, again shortly before it expires. */
  private async authorise(session: Session, address: string): Promise<void> {
    const sb = this.serviceBus!;
    const entity = address.replace(/^\/+/, "");
    const audience = `sb://${sb.host}/${entity}`;
    const now = Math.floor(Date.now() / 1000);
    const current = session.tokens.get(audience);
    if (current && current.expiresAt - now > 300) return current.put;
    const expiresAt = now + this.tokenLifetimeSeconds;
    const put = this.putToken(session, audience, serviceBusSasToken(audience, sb.keyName, sb.key, expiresAt));
    session.tokens.set(audience, { expiresAt, put });
    put.catch(() => session.tokens.delete(audience));
    return put;
  }

  private async putToken(session: Session, audience: string, token: string): Promise<void> {
    if (!session.cbs) {
      session.cbs = new Promise((resolve, reject) => {
        const replyTo = `cbs-${randomUUID()}`;
        const receiver = session.connection.open_receiver({ source: { address: "$cbs" }, target: { address: replyTo } });
        const sender = session.connection.open_sender({ target: { address: "$cbs" } });
        let open = 0;
        const opened = () => {
          open += 1;
          if (open === 2) resolve({ sender, receiver, replyTo });
        };
        receiver.once("receiver_open", opened);
        sender.once("sender_open", opened);
        receiver.once("receiver_error", (c: EventContext) => reject(toError(c.receiver?.error, "could not open the CBS link")));
        sender.once("sender_error", (c: EventContext) => reject(toError(c.sender?.error, "could not open the CBS link")));
      });
    }
    const cbs = await session.cbs;
    const id = randomUUID();
    await new Promise<void>((resolve, reject) => {
      session.cbsReplies.set(id, { resolve, reject });
      const send = () =>
        cbs.sender.send({
          message_id: id,
          reply_to: cbs.replyTo,
          to: "$cbs",
          application_properties: { operation: "put-token", type: "servicebus.windows.net:sastoken", name: audience },
          body: token,
        });
      if (cbs.sender.sendable()) send();
      else cbs.sender.once("sendable", send);
    });
  }
}

function toError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  if (error && typeof error === "object") {
    const e = error as { condition?: string; description?: string };
    if (e.condition || e.description) return new Error(`${fallback}: ${[e.condition, e.description].filter(Boolean).join(" ")}`);
  }
  return new Error(fallback);
}
