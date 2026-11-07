/**
 * Bridges the standard handler to node:http, Express, Fastify (via its raw request) and anything
 * else built on IncomingMessage/ServerResponse.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

export type FetchHandler = (request: Request) => Promise<Response>;

/** A Web Request for this IncomingMessage. The body streams; nothing is buffered here. */
export function toWebRequest(req: IncomingMessage, origin = "http://localhost"): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(new URL(req.url ?? "/", origin), {
    method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
  } as RequestInit);
}

/** Writes a Web Response to a ServerResponse. */
export async function sendWebResponse(response: Response, res: ServerResponse): Promise<void> {
  res.statusCode = response.status;
  for (const [name, value] of response.headers) res.setHeader(name, value);
  res.end(Buffer.from(await response.arrayBuffer()));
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
      await sendWebResponse(await handler(toWebRequest(req)), res);
    } catch {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  };
}
