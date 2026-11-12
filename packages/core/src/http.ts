import { TokenBucketRateLimiter } from "./rate-limit.js";
import { DEFAULT_LIMITS, DEFAULT_MESSAGES, formatMessage, type Limits, type MessageKey, type Messages } from "./rules.js";
import { createFeedbackService, type FeedbackService, type FeedbackServiceOptions, type SubmissionContext } from "./service.js";
import type { Logger, RateLimiter, StoredFile } from "./types.js";
import type { RawSubmission, ValidationErrors } from "./validate.js";

export interface FeedbackHandlerOptions extends FeedbackServiceOptions {
  /**
   * The flood guard. Default: 10 a minute for the whole endpoint (one shared bucket), because
   * without trusted proxy headers every visitor looks the same. Give `clientKey` for per-visitor
   * buckets, or `false` to turn it off (e.g. when the platform already limits).
   */
  rateLimiter?: RateLimiter | false;
  /**
   * The bucket a request counts against, e.g. the user id, or the client IP your proxy sets
   * (`rateLimitKeyForIp(ip)` gives one bucket per IPv4 address or IPv6 /64, so rotating addresses
   * inside one subscriber's /64 gains nothing). Only use headers your own infrastructure sets:
   * anything else can be forged.
   */
  clientKey?: (request: Request) => string | Promise<string>;
  /** Who is sending, from the host's own session. Never read from the body. */
  identify?: (request: Request) => SubmissionContext | null | Promise<SubmissionContext | null>;
  /** Store the User-Agent header with the report. Off by default (privacy). */
  storeUserAgent?: boolean;
  /** Derive the visitor's IP from the request. Passed to the challenge verifier when set. */
  remoteIp?: (request: Request) => string | undefined;
}

export type FeedbackHandler = ((request: Request) => Promise<Response>) & { service: FeedbackService };

const PROBLEM_TYPES: Record<number, string> = {
  400: "https://tools.ietf.org/html/rfc9110#section-15.5.1",
  405: "https://tools.ietf.org/html/rfc9110#section-15.5.6",
  413: "https://tools.ietf.org/html/rfc9110#section-15.5.14",
  415: "https://tools.ietf.org/html/rfc9110#section-15.5.16",
  429: "https://tools.ietf.org/html/rfc6585#section-4",
  500: "https://tools.ietf.org/html/rfc9110#section-15.6.1",
};

/** An `application/problem+json` response in the shape ASP.NET Core uses for validation problems. */
export function problem(status: number, title: string, errors?: ValidationErrors, headers?: Record<string, string>): Response {
  const body = { type: PROBLEM_TYPES[status], title, status, ...(errors ? { errors } : {}) };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/problem+json; charset=utf-8", "x-content-type-options": "nosniff", ...headers },
  });
}

/**
 * Headers for serving a stored attachment from your own app (a triage page, an admin download):
 * the type Earful decided from the bytes, never sniffed by the browser, always downloaded rather
 * than rendered on your origin, and never cached by shared caches.
 *
 * @experimental
 */
export function attachmentHeaders(file: Pick<StoredFile, "key" | "contentType" | "size">): Record<string, string> {
  const name =
    file.key
      .split("/")
      .pop()
      ?.replace(/[^A-Za-z0-9_.-]/g, "") || "attachment";
  return {
    "content-type": file.contentType,
    "content-length": String(file.size),
    "content-disposition": `attachment; filename="${name}"`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "private, no-store",
  };
}

class TooLarge extends Error {}

/** The body as bytes, refusing (TooLarge) as soon as it passes `max`, whatever Content-Length said. */
async function readLimited(request: Request, max: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new TooLarge();
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

const isFile = (value: unknown): value is Blob => typeof value === "object" && value !== null && "arrayBuffer" in value;
const field = (value: FormDataEntryValue | null) => (typeof value === "string" ? value : undefined);

/** Most multipart parts a body may hold (the same limit as ASP.NET Core's form reader). */
const MAX_PARTS = 1024;

/**
 * How many parts the multipart body declares (boundary delimiters, less the closing one), counting
 * no further than `stopAfter`. A linear (Knuth-Morris-Pratt) search, so no body or boundary the
 * visitor picks makes it slow.
 */
function countParts(body: Uint8Array, contentType: string, stopAfter: number): number {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const value = boundary?.[1] ?? boundary?.[2];
  if (!value) return 0;
  const needle = new TextEncoder().encode(`--${value}`);
  const fallback = prefixTable(needle);
  let delimiters = 0;
  let matched = 0;
  for (let i = 0; i < body.length && delimiters <= stopAfter; i++) {
    while (matched > 0 && body[i] !== needle[matched]) matched = fallback[matched - 1] as number;
    if (body[i] === needle[matched]) matched++;
    if (matched === needle.length) {
      delimiters++;
      matched = 0;
    }
  }
  return delimiters - 1;
}

/** For each prefix of `needle`, the length of its longest proper prefix that is also a suffix. */
function prefixTable(needle: Uint8Array): Uint32Array {
  const table = new Uint32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i++) {
    while (k > 0 && needle[i] !== needle[k]) k = table[k - 1] as number;
    if (needle[i] === needle[k]) k++;
    table[i] = k;
  }
  return table;
}

/** Reads a multipart or JSON body into a raw submission; null when it cannot be read. */
async function parse(request: Request, body: Uint8Array, mediaType: string): Promise<RawSubmission | null> {
  if (mediaType === "application/json") {
    try {
      const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
      const { category, message, contactEmail, page, website, challengeToken } = json as Record<string, unknown>;
      return { category, message, contactEmail, page, website, challengeToken, files: [] };
    } catch {
      return null;
    }
  }
  // The platform's form parser has no limit on parts: many tiny ones within the 10 MiB cap cost
  // about thirty times the body in memory. Refused here, before parsing, like the .NET reader does.
  if (countParts(body, request.headers.get("content-type") ?? "", MAX_PARTS + 1) > MAX_PARTS) return null;
  try {
    const form = await new Request(request.url, {
      method: "POST",
      headers: { "content-type": request.headers.get("content-type") ?? "" },
      body: body as BodyInit,
    }).formData();
    const files: Uint8Array[] = [];
    for (const entry of form.getAll("files")) {
      if (isFile(entry)) files.push(new Uint8Array(await entry.arrayBuffer()));
    }
    return {
      category: field(form.get("category")),
      message: field(form.get("message")),
      contactEmail: field(form.get("contactEmail")),
      page: field(form.get("page")),
      website: field(form.get("website")),
      challengeToken: field(form.get("challengeToken")),
      files,
    };
  } catch {
    return null;
  }
}

/**
 * The endpoint as a standard `(Request) => Promise<Response>` function: export it as `POST` from a
 * Next.js route handler, mount it in Hono, Bun or Deno, or wrap it with `toNodeListener` for
 * node:http and Express.
 */
export function createFeedbackHandler(options: FeedbackHandlerOptions): FeedbackHandler {
  const service = createFeedbackService(options);
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const messages: Messages = { ...DEFAULT_MESSAGES, ...options.messages };
  const say = (key: MessageKey) => formatMessage(messages[key], limits);
  const logger: Logger = options.logger ?? console;
  const limiter =
    options.rateLimiter === false ? null : (options.rateLimiter ?? new TokenBucketRateLimiter({ capacity: 10, refillPerSecond: 10 / 60 }));

  const handler = async (request: Request): Promise<Response> => {
    const methodResp = checkMethod(request);
    if (methodResp) return methodResp;

    const rateResp = await checkRateLimit(request);
    if (rateResp) return rateResp;

    let body: Uint8Array;
    let mediaType: string;
    try {
      const result = await readBodyAndMediaType(request, limits, say);
      body = result.body;
      mediaType = result.mediaType;
    } catch (error) {
      if (error instanceof ContentTooLarge) return problem(413, "Content too large.", { request: [error.say] });
      if (error instanceof UnsupportedMediaType) return problem(415, "Unsupported media type.", { request: [error.say] });
      throw error;
    }

    const raw = await parse(request, body, mediaType);
    if (!raw) return problem(400, "One or more validation errors occurred.", { request: [say("request.malformed")] });

    const context = await buildContext(request);
    return await submitAndRespond(raw, context);
  };

  return Object.assign(handler, { service });

  // ---- inner helpers (closures over factory locals) ----

  function checkMethod(request: Request): Response | undefined {
    if (request.method !== "POST") {
      return problem(405, "Use POST to send feedback.", undefined, { allow: "POST" });
    }
  }

  async function checkRateLimit(request: Request): Promise<Response | undefined> {
    if (!limiter) return;
    const key = options.clientKey ? await options.clientKey(request) : "all";
    const decision = await limiter.take(key);
    if (!decision.allowed) {
      return problem(
        429,
        "Too many requests.",
        { request: [say("request.rateLimited")] },
        { "retry-after": String(decision.retryAfterSeconds) },
      );
    }
  }

  async function readBodyAndMediaType(
    request: Request,
    limits: Limits,
    say: (key: MessageKey) => string,
  ): Promise<{ body: Uint8Array; mediaType: string }> {
    const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/json" && mediaType !== "multipart/form-data") {
      throw new UnsupportedMediaType(say("request.unsupportedMediaType"));
    }
    try {
      return { body: await readLimited(request, limits.maxRequestBytes), mediaType };
    } catch (error) {
      if (error instanceof TooLarge) {
        throw new ContentTooLarge(say("request.tooLarge"));
      }
      throw error;
    }
  }

  async function buildContext(request: Request): Promise<SubmissionContext> {
    const identity = options.identify ? await options.identify(request) : null;
    return {
      ...identity,
      userAgent: options.storeUserAgent ? request.headers.get("user-agent") : null,
      remoteIp: options.remoteIp ? (options.remoteIp(request) ?? null) : null,
    };
  }

  async function submitAndRespond(raw: RawSubmission, context: SubmissionContext): Promise<Response> {
    try {
      const result = await service.submit(raw, context);
      if (!result.ok) return problem(400, "One or more validation errors occurred.", result.errors);
      return new Response(JSON.stringify({ id: result.id }), {
        status: 202,
        headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" },
      });
    } catch (error) {
      logger.warn("feedback report could not be stored", { error: String(error) });
      return problem(500, "The report could not be stored. Please try again.");
    }
  }
}

class UnsupportedMediaType extends Error {
  readonly say: string;
  constructor(say: string) {
    super("unsupported_media_type");
    this.say = say;
  }
}

class ContentTooLarge extends Error {
  readonly say: string;
  constructor(say: string) {
    super("content_too_large");
    this.say = say;
  }
}
