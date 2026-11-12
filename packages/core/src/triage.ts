/**
 * The triage API: a read/write interface for reviewing and managing reports.
 *
 * Routes are relative to a base path (default `""`). Every response carries
 * `x-content-type-options: nosniff` and `cache-control: no-store`.
 *
 * @experimental This API may change in any minor release.
 */

import type { EventLink, StatusChangeDetails } from "./events.js";
import { attachmentHeaders } from "./http.js";
import { FEEDBACK_STATUSES } from "./statuses.js";
import { countDecision } from "./telemetry.js";
import type { FeedbackReport, FeedbackStatus, FileStore, TriageStore } from "./types.js";

/** Options for {@link createTriageHandler}. @experimental */
export interface TriageHandlerOptions {
  /** The triage store (read + write). */
  store: TriageStore;
  /** Optional file store: when absent, /files answers 404. */
  files?: FileStore;
  /** Bearer tokens accepted for every request. Must contain at least one non-blank token. */
  tokens: readonly string[];
  /** The base path the API lives under. Defaults to `""`. */
  basePath?: string;
}

/**
 * An `application/problem+json` response in the shape ASP.NET Core uses for validation problems,
 * extended with 401 and 404 type URLs.
 */
function triageProblem(status: number, title: string, errors?: Record<string, string[]>, headers?: Record<string, string>): Response {
  const typeMap: Record<number, string> = {
    400: "https://tools.ietf.org/html/rfc9110#section-15.5.1",
    401: "https://tools.ietf.org/html/rfc9110#section-15.5.2",
    404: "https://tools.ietf.org/html/rfc9110#section-15.5.5",
    405: "https://tools.ietf.org/html/rfc9110#section-15.5.6",
    413: "https://tools.ietf.org/html/rfc9110#section-15.5.14",
    415: "https://tools.ietf.org/html/rfc9110#section-15.5.16",
    429: "https://tools.ietf.org/html/rfc9110#section-15.5.18",
    500: "https://tools.ietf.org/html/rfc9110#section-15.6.1",
  };
  const body = { type: typeMap[status], title, status, ...(errors ? { errors } : {}) };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/problem+json; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

/** SHA-256 with Web Crypto, so the handler runs wherever `Request` does (core stays free of `node:`). */
async function sha256(input: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
}

/**
 * Whether the Authorization header carries one of the tokens. Digests are compared in full (equal
 * length, no early exit) and every token is checked, so timing says nothing about how much matched.
 */
async function checkAuth(authorization: string | null, tokenDigests: readonly Uint8Array[]): Promise<boolean> {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
  if (!match) return false;
  const given = await sha256(match[1]!);
  let found = 0;
  for (const digest of tokenDigests) {
    let diff = 0;
    for (let i = 0; i < digest.length; i++) diff |= digest[i]! ^ given[i]!;
    found |= diff === 0 ? 1 : 0;
  }
  return found === 1;
}

/** A single report as the API returns it: never the reply email, the reporter id or the file keys. */
function reportView(report: FeedbackReport): {
  id: string;
  shortRef: string;
  category: string;
  message: string;
  page: string | null;
  status: FeedbackStatus;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
  replyPossible: boolean;
  userAgent: string | null;
  files: { index: number; contentType: string; size: number }[];
} {
  const shortRef = report.id.replaceAll("-", "").slice(0, 8);
  return {
    id: report.id,
    shortRef,
    category: report.category,
    message: report.message,
    page: report.page,
    status: report.status,
    resolution: report.resolution,
    createdAt: report.createdAt.toISOString(),
    resolvedAt: report.resolvedAt?.toISOString() ?? null,
    replyPossible: report.contactEmail !== null,
    userAgent: report.userAgent,
    files: report.files.map((f, i) => ({ index: i + 1, contentType: f.contentType, size: f.size })),
  };
}

/** Validate a single link: { rel: string (1-50), href: absolute http/https (1-2000) }. */
function isValidLink(value: unknown): value is { rel: string; href: string } {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.rel !== "string" || typeof obj.href !== "string") return false;
  if (obj.rel.length < 1 || obj.rel.length > 50) return false;
  if (obj.href.length < 1 || obj.href.length > 2000) return false;
  try {
    const url = new URL(obj.href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.hostname === "") return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * The triage endpoint as a standard `(Request) => Promise<Response>` function.
 *
 * @experimental
 */
export function createTriageHandler(options: TriageHandlerOptions): (request: Request) => Promise<Response> {
  const { store, files, tokens } = options;
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");

  if (tokens.length === 0 || tokens.some((token) => !token || token.trim() === "")) {
    throw new Error("Triage requires at least one token, and no blank ones.");
  }
  const tokenDigests = Promise.all(tokens.map(sha256));

  const handler = async (request: Request): Promise<Response> => {
    // Strip the base path from the URL.
    const url = new URL(request.url);
    // Only paths under the base path ("/api/triage/x", never "/api/triagex").
    if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
      return triageProblem(404, "Not found.");
    }
    const pathname = url.pathname.slice(basePath.length) || "/";

    if (!(await checkAuth(request.headers.get("authorization"), await tokenDigests))) {
      return triageProblem(401, "Authentication required.", undefined, { "WWW-Authenticate": "Bearer" });
    }

    const secureHeaders: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    };

    return dispatchRoute(pathname, request.method, { store, files, secureHeaders }, request);
  };

  return handler;
}

interface RouteContext {
  store: TriageStore;
  files: FileStore | undefined;
  secureHeaders: Record<string, string>;
}

async function dispatchRoute(pathname: string, method: string, ctx: RouteContext, request: Request): Promise<Response> {
  // GET /reports
  if (pathname === "/reports" && method === "GET") {
    return handleListReports(new URL(request.url), ctx.store, ctx.secureHeaders);
  }

  // GET /reports/{ref}/files/{n}
  const fileMatch = /^\/reports\/([^/]+)\/files\/([^/]+)$/.exec(pathname);
  if (fileMatch && method === "GET") {
    return handleGetFile(ctx.store, ctx.files, fileMatch[1]!, fileMatch[2]!);
  }

  // POST /reports/{ref}/status
  const statusMatch = /^\/reports\/([^/]+)\/status$/.exec(pathname);
  if (statusMatch && method === "POST") {
    return handleSetStatus(ctx.store, statusMatch[1]!, request);
  }

  // GET /reports/{ref}
  const reportMatch = /^\/reports\/([^/]+)$/.exec(pathname);
  if (reportMatch && method === "GET") {
    return handleGetReport(ctx.store, reportMatch[1]!, ctx.secureHeaders);
  }

  // Any other path: 404
  return triageProblem(404, "Not found.");
}

async function handleListReports(url: URL, store: TriageStore, secureHeaders: Record<string, string>): Promise<Response> {
  const statusParam = url.searchParams.get("status");
  const limitParam = url.searchParams.get("limit");

  // Validate status.
  let status: FeedbackStatus | undefined;
  if (statusParam !== null) {
    const s = statusParam as FeedbackStatus;
    if (!FEEDBACK_STATUSES.includes(s)) {
      return triageProblem(400, "One or more validation errors occurred.", { status: [`Unknown status: ${statusParam}.`] });
    }
    status = s;
  }

  // Validate limit.
  let limit = 50;
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      return triageProblem(400, "One or more validation errors occurred.", { limit: ["limit must be an integer between 1 and 200."] });
    }
    limit = parsed;
  }

  const reports = await store.list({ status, limit });
  const views = reports.map(reportView);
  return new Response(JSON.stringify(views), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...secureHeaders },
  });
}

async function handleGetReport(store: TriageStore, ref: string, secureHeaders: Record<string, string>): Promise<Response> {
  const report = await store.find(ref);
  if (!report) {
    return triageProblem(404, "Report not found.");
  }
  const view = reportView(report);
  return new Response(JSON.stringify(view), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...secureHeaders },
  });
}

async function handleGetFile(store: TriageStore, fileStore: FileStore | undefined, ref: string, nStr: string): Promise<Response> {
  // Positions are 1, 2, 3...: digits only, so "1e0" or " 1" are not files.
  const n = /^[1-9][0-9]{0,3}$/.test(nStr) ? Number(nStr) : 0;
  if (n < 1) {
    return triageProblem(404, "File not found.");
  }

  // Find the report.
  const report = await store.find(ref);
  if (!report) {
    return triageProblem(404, "Report not found.");
  }

  // Validate file index against report files.
  if (n > report.files.length) {
    return triageProblem(404, "File not found.");
  }

  // Check file store exists.
  if (!fileStore?.read) {
    return triageProblem(404, "File not found.");
  }

  // Get the file key (1-based to 0-based).
  const file = report.files[n - 1];
  if (!file) {
    return triageProblem(404, "File not found.");
  }
  const bytes = await fileStore.read(file.key);
  if (!bytes) {
    return triageProblem(404, "File not found.");
  }

  const headers = {
    ...attachmentHeaders(file),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };

  return new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200, headers });
}

async function handleSetStatus(store: TriageStore, ref: string, request: Request): Promise<Response> {
  // Parse and validate the JSON body first.
  const parsed = await parseBody(request);
  if (!parsed.ok) return triageProblem(400, "One or more validation errors occurred.");
  const obj = parsed.body as Record<string, unknown>;

  const errors: Record<string, string[]> = {};
  const { statusVal, resolutionVal, actorVal, reasonVal, linksVal } = extractFields(obj);

  validateStatus(statusVal, errors);
  validateResolution(resolutionVal, errors);
  validateActor(actorVal, errors);
  validateReason(reasonVal, errors);
  validateLinks(linksVal, errors);

  if (Object.keys(errors).length > 0) {
    return triageProblem(400, "One or more validation errors occurred.", errors);
  }

  const values = resolveValues(statusVal, resolutionVal, actorVal, reasonVal, linksVal);

  // Now find the report (for 404).
  const report = await store.find(ref);
  if (!report) {
    return triageProblem(404, "Report not found.");
  }

  const details = buildDetails(values);

  const ok = await store.setStatus(report.id, values.status, values.resolution, details);
  return applySetStatusResult(ok, values.status, values.actor);
}

interface ParsedBody {
  ok: boolean;
  body?: unknown;
}

function parseBody(request: Request): Promise<ParsedBody> {
  return request
    .text()
    .then((text) => ({ ok: true, body: JSON.parse(text) }))
    .catch(() => ({ ok: false }));
}

interface ResolvedValues {
  status: FeedbackStatus;
  resolution: string | null;
  actor: string | undefined;
  reason: string | undefined;
  links: EventLink[];
}

function resolveValues(
  statusVal: unknown,
  resolutionVal: unknown,
  actorVal: unknown,
  reasonVal: unknown,
  linksVal: unknown,
): ResolvedValues {
  const status = statusVal as FeedbackStatus;
  const resolution = resolveNullableString(resolutionVal, null);
  const actor = resolveNullableString(actorVal, undefined);
  const reason = resolveNullableString(reasonVal, undefined);
  const links = resolveLinks(linksVal);
  return { status, resolution, actor, reason, links };
}

function resolveNullableString<T>(val: unknown, fallback: T): string | T {
  if (val === undefined || val === null) return fallback;
  return val as string;
}

function resolveLinks(linksVal: unknown): EventLink[] {
  if (linksVal === undefined) return [];
  return (linksVal as unknown[]).filter(isValidLink) as EventLink[];
}

function buildDetails(values: ResolvedValues): StatusChangeDetails {
  const details: StatusChangeDetails = {};
  if (values.actor !== undefined) details.actor = values.actor;
  if (values.reason !== undefined) details.reason = values.reason;
  if (values.links.length > 0) details.links = values.links;
  return details;
}

function applySetStatusResult(ok: boolean, status: FeedbackStatus, actor: string | undefined): Response {
  if (ok) countDecision(status, actor);
  if (!ok) return triageProblem(404, "Report not found.");
  return new Response(null, { status: 204, headers: { "x-content-type-options": "nosniff", "cache-control": "no-store" } });
}

function extractFields(obj: Record<string, unknown>): {
  statusVal: unknown;
  resolutionVal: unknown;
  actorVal: unknown;
  reasonVal: unknown;
  linksVal: unknown;
} {
  return {
    statusVal: obj.status,
    resolutionVal: obj.resolution,
    actorVal: obj.actor,
    reasonVal: obj.reason,
    linksVal: obj.links,
  };
}

function validateStatus(val: unknown, errors: Record<string, string[]>): void {
  // status is required, must be a known status.
  if (val === undefined || val === null || typeof val !== "string") {
    errors.status = ["status is required."];
  } else if (!FEEDBACK_STATUSES.includes(val as FeedbackStatus)) {
    errors.status = [`Unknown status: ${val}.`];
  }
}

function validateResolution(val: unknown, errors: Record<string, string[]>): void {
  // resolution optional string, max 500 chars.
  if (val !== undefined && val !== null) {
    if (typeof val !== "string") {
      errors.resolution = ["resolution must be a string."];
    } else if ((val as string).length > 500) {
      errors.resolution = ["resolution must be at most 500 characters."];
    }
  }
}

function validateActor(val: unknown, errors: Record<string, string[]>): void {
  // actor optional string, 1..200 chars.
  if (val !== undefined && val !== null) {
    if (typeof val !== "string") {
      errors.actor = ["actor must be a string."];
    } else if (val.length < 1 || (val as string).length > 200) {
      errors.actor = ["actor must be between 1 and 200 characters."];
    }
  }
}

function validateReason(val: unknown, errors: Record<string, string[]>): void {
  // reason optional string, max 2000 chars.
  if (val !== undefined && val !== null) {
    if (typeof val !== "string") {
      errors.reason = ["reason must be a string."];
    } else if ((val as string).length > 2000) {
      errors.reason = ["reason must be at most 2000 characters."];
    }
  }
}

function validateLinks(val: unknown, errors: Record<string, string[]>): void {
  // links optional array of link objects, max 10 items.
  if (val !== undefined) {
    if (!Array.isArray(val)) {
      errors.links = ["links must be an array."];
    } else if ((val as unknown[]).length > 10) {
      errors.links = ["links must have at most 10 items."];
    } else {
      for (let i = 0; i < (val as unknown[]).length; i++) {
        if (!isValidLink((val as unknown[])[i])) {
          errors[`links[${i}]`] = ["Each link must have a non-empty rel (1-50 chars) and an absolute http/https href (1-2000 chars)."];
        }
      }
    }
  }
}
