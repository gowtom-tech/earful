/**
 * Bridges the standard handler to node:http, Express, Fastify (via its raw request) and anything
 * else built on IncomingMessage/ServerResponse.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export type FetchHandler = (request: Request) => Promise<Response>;

/** After answering early, how long to keep reading and dropping a body the client is still sending. */
const LINGER_IDLE_MS = 5_000;
const LINGER_TOTAL_MS = 30_000;

/**
 * The request as a Web Request, and a switch that drops the rest of its body unread. The body
 * streams; nothing is buffered here beyond the stream's 64 KiB queue. Cancelling the body (as the
 * handler does when it is too large) drops the rest too, instead of destroying the socket: a
 * destroyed socket resets the connection, and the client may never see the answer.
 */
function bridge(req: IncomingMessage, origin: string): { request: Request; drop: () => void } {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  let dropping = false;
  const drop = () => {
    if (dropping) return;
    dropping = true;
    req.resume();
  };
  const body = hasBody
    ? new ReadableStream<Uint8Array>(
        {
          start(controller) {
            req.on("data", (chunk: Buffer) => {
              if (dropping) return;
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              if ((controller.desiredSize ?? 0) <= 0) req.pause();
            });
            req.on("end", () => {
              if (!dropping) controller.close();
            });
            req.on("error", (error) => {
              if (!dropping) controller.error(error);
            });
            req.pause();
          },
          pull() {
            if (!dropping) req.resume();
          },
          cancel: drop,
        },
        { highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength },
      )
    : undefined;
  const request = new Request(new URL(req.url ?? "/", origin), {
    method,
    headers,
    ...(body ? { body, duplex: "half" } : {}),
  } as RequestInit);
  return { request, drop };
}

/** A Web Request for this IncomingMessage. The body streams; nothing is buffered here. */
export function toWebRequest(req: IncomingMessage, origin = "http://localhost"): Request {
  return bridge(req, origin).request;
}

/** Writes a Web Response to a ServerResponse. */
export async function sendWebResponse(response: Response, res: ServerResponse): Promise<void> {
  res.statusCode = response.status;
  for (const [name, value] of response.headers) res.setHeader(name, value);
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** Resolves once the request's body has all arrived, the client has gone, or it stalls. */
function bodyFinished(req: IncomingMessage): Promise<void> {
  if (req.complete || req.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let idle: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(idle);
      clearTimeout(total);
      req.off("data", kick);
      req.off("end", finish);
      req.off("close", finish);
      resolve();
    };
    const kick = () => {
      clearTimeout(idle);
      idle = setTimeout(finish, LINGER_IDLE_MS).unref();
    };
    const total = setTimeout(finish, LINGER_TOTAL_MS).unref();
    req.on("data", kick);
    req.once("end", finish);
    req.once("close", finish);
    kick();
  });
}

/**
 * `(req, res)` for node:http or Express:
 *
 * ```ts
 * app.post("/api/feedback", toNodeListener(handler));
 * ```
 */
export function toNodeListener(handler: FetchHandler) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const { request, drop } = bridge(req, "http://localhost");
      const response = await handler(request);
      if (req.complete) {
        await sendWebResponse(response, res);
        return;
      }
      // Answered before the whole body arrived (413, 415, 429): this connection cannot carry another
      // request, or the next one would wait behind bytes nobody reads, so it closes. But not yet:
      // closing a socket the client is still sending on resets it, and the client may lose the
      // answer. Send the whole answer, drop the rest of the body as it arrives, and end the
      // connection once the client has finished sending (or stalls, or the time is up).
      drop();
      res.statusCode = response.status;
      for (const [name, value] of response.headers) res.setHeader(name, value);
      const bytes = Buffer.from(await response.arrayBuffer());
      res.setHeader("content-length", bytes.length);
      res.setHeader("connection", "close");
      res.write(bytes);
      await bodyFinished(req);
      res.end();
    } catch {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  };
}
