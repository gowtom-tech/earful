import { DEFAULT_LIMITS } from "@earful-dev/core/rules";

/** One captured client-side failure signal (opt-in only; scrubbed of secrets and PII). */
export interface DiagnosticEntry {
  kind: "error" | "rejection" | "console" | "fetch";
  at: string;
  summary: string;
}

/** Options for {@link createDiagnosticsCollector}. */
export interface DiagnosticsCollectorOptions {
  /** Maximum entries retained in the ring buffer (default 10). */
  maxEntries?: number;
  /** Maximum characters kept per entry summary (default 200). */
  maxEntryLength?: number;
  /** Capture `window` `error` and `unhandledrejection` events (default true). */
  captureWindowErrors?: boolean;
  /** Capture `console.error` calls (default true). */
  captureConsoleErrors?: boolean;
  /** Capture failed `fetch` calls (HTTP >= 400 or network throws; pathname + status only, default true). */
  captureFailedFetch?: boolean;
}

/** Options for {@link DiagnosticsCollector.wrapFetcher}. */
export interface WrapFetcherOptions {
  /** Optional getter returning the active browser W3C `traceparent` (forwarded as HTTP header + diagnostic metadata). */
  traceparent?: () => string | undefined;
  /** Optional getter returning a browser OpenTelemetry `session.id` (never PII). */
  sessionId?: () => string | undefined;
  /** Maximum total `message` length allowed by the server (default `DEFAULT_LIMITS.maxMessageLength`). */
  maxMessageLength?: number;
}

/** Opt-in ring buffer of recent browser errors plus a `fetcher` wrapper for `<Earful>` / `<earful-feedback>`. */
export interface DiagnosticsCollector {
  /** Hooks global error/console/fetch listeners on `target` (default `globalThis`); returns an uninstall function. */
  install(target?: typeof globalThis): () => void;
  /** Records a custom diagnostic entry after scrubbing and capping. */
  record(kind: DiagnosticEntry["kind"], summary: string): void;
  /** Returns a snapshot of captured entries (oldest to newest). */
  snapshot(): DiagnosticEntry[];
  /** Empties the buffer. */
  clear(): void;
  /** Wraps `fetch` for `<Earful fetcher={...}>` to attach scrubbed diagnostics and valid W3C `traceparent`. */
  wrapFetcher(baseFetch?: typeof fetch, options?: WrapFetcherOptions): typeof fetch;
}

const TRACEPARENT = /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;
const URL_QUERY_OR_HASH = /(https?:\/\/[^\s?#]+)[?#][^\s]*/gi;
const BEARER_OR_BASIC = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/** Strips URL query/fragment params, auth tokens, and emails from diagnostic text, then caps length. */
export function scrubDiagnosticText(raw: string, maxLength = 200): string {
  const cleaned = raw
    .replace(URL_QUERY_OR_HASH, "$1")
    .replace(BEARER_OR_BASIC, "$1 [redacted]")
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLength ? `${cleaned.slice(0, Math.max(0, maxLength - 1))}…` : cleaned;
}

function safePathname(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw, "http://local.invalid").pathname;
  } catch {
    return raw.split(/[?#]/)[0] || "/";
  }
}

function validTraceparent(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && TRACEPARENT.test(trimmed) ? trimmed : undefined;
}

/** Formats captured diagnostics and optional OTel trace/session metadata into a compact text footer. */
export function formatDiagnostics(entries: readonly DiagnosticEntry[], meta: { traceparent?: string; sessionId?: string } = {}): string {
  const lines: string[] = [];
  const tp = validTraceparent(meta.traceparent);
  if (tp) lines.push(`traceparent: ${tp}`);
  if (meta.sessionId?.trim()) lines.push(`session: ${scrubDiagnosticText(meta.sessionId, 80)}`);
  for (const e of entries) lines.push(`[${e.kind}] ${e.summary}`);
  return lines.length === 0 ? "" : `\n\n--- Diagnostics ---\n${lines.join("\n")}`;
}

function appendWithinLimit(message: string, suffix: string, maxLen: number): string {
  if (!suffix || message.length >= maxLen) return message;
  const remaining = maxLen - message.length;
  if (suffix.length <= remaining) return message + suffix;
  return remaining > 24 ? `${message}${suffix.slice(0, remaining - 1)}…` : message;
}

function attachToJson(raw: string, suffix: string, maxLen: number): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.message !== "string") return raw;
    parsed.message = appendWithinLimit(parsed.message, suffix, maxLen);
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}

function attachToFormData(form: FormData, suffix: string, maxLen: number): FormData {
  const msg = form.get("message");
  if (typeof msg !== "string") return form;
  const next = new FormData();
  for (const [k, v] of form.entries()) next.append(k, k === "message" ? appendWithinLimit(msg, suffix, maxLen) : v);
  return next;
}

function attachToBody(body: BodyInit | null | undefined, suffix: string, maxLen: number): BodyInit | null | undefined {
  if (!suffix || body == null) return body;
  if (typeof body === "string") return attachToJson(body, suffix, maxLen);
  if (typeof FormData !== "undefined" && body instanceof FormData) return attachToFormData(body, suffix, maxLen);
  return body;
}

function hookWindowErrors(target: typeof globalThis, record: (kind: DiagnosticEntry["kind"], text: string) => void): () => void {
  if (typeof target.addEventListener !== "function") return () => {};
  const onError = (ev: Event) => {
    const err = ev as ErrorEvent;
    const msg = err.error instanceof Error ? `${err.error.name}: ${err.error.message}` : err.message || "Uncaught error";
    record("error", msg);
  };
  const onRejection = (ev: Event) => {
    const rej = ev as PromiseRejectionEvent;
    const reason = rej.reason instanceof Error ? `${rej.reason.name}: ${rej.reason.message}` : String(rej.reason ?? "Unhandled rejection");
    record("rejection", reason);
  };
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
  };
}

function hookConsoleErrors(target: typeof globalThis, record: (kind: DiagnosticEntry["kind"], text: string) => void): () => void {
  const con = target.console;
  if (!con || typeof con.error !== "function") return () => {};
  const orig = con.error;
  con.error = (...args: unknown[]) => {
    const text = args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" ");
    record("console", text);
    return orig.apply(con, args);
  };
  return () => {
    con.error = orig;
  };
}

function hookFailedFetch(target: typeof globalThis, record: (kind: DiagnosticEntry["kind"], text: string) => void): () => void {
  if (typeof target.fetch !== "function") return () => {};
  const orig = target.fetch;
  target.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    const path = safePathname(input);
    try {
      const res = await orig.call(target, input, init);
      if (res.status >= 400) record("fetch", `${method} ${path} -> ${res.status}`);
      return res;
    } catch (error) {
      record("fetch", `${method} ${path} -> network error (${error instanceof Error ? error.name : "Error"})`);
      throw error;
    }
  }) as typeof fetch;
  return () => {
    target.fetch = orig;
  };
}

/**
 * Creates an opt-in diagnostics collector that records recent browser errors and failed requests
 * (scrubbed of query strings, auth tokens, and emails) and plugs into `<Earful fetcher={...}>`.
 */
export function createDiagnosticsCollector(options: DiagnosticsCollectorOptions = {}): DiagnosticsCollector {
  const maxEntries = Math.max(1, options.maxEntries ?? 10);
  const maxEntryLength = Math.max(20, options.maxEntryLength ?? 200);
  const buffer: DiagnosticEntry[] = [];

  const record = (kind: DiagnosticEntry["kind"], raw: string): void => {
    const summary = scrubDiagnosticText(raw, maxEntryLength);
    if (!summary) return;
    buffer.push({ kind, at: new Date().toISOString(), summary });
    if (buffer.length > maxEntries) buffer.shift();
  };

  return {
    record,
    snapshot: () => [...buffer],
    clear: () => {
      buffer.length = 0;
    },
    install(target: typeof globalThis = globalThis): () => void {
      const cleanups: (() => void)[] = [];
      if (options.captureWindowErrors !== false) cleanups.push(hookWindowErrors(target, record));
      if (options.captureConsoleErrors !== false) cleanups.push(hookConsoleErrors(target, record));
      if (options.captureFailedFetch !== false) cleanups.push(hookFailedFetch(target, record));
      return () => {
        for (const fn of cleanups.reverse()) fn();
      };
    },
    wrapFetcher(baseFetch: typeof fetch = globalThis.fetch, wrapOptions: WrapFetcherOptions = {}): typeof fetch {
      const maxLen = wrapOptions.maxMessageLength ?? DEFAULT_LIMITS.maxMessageLength;
      return (input: RequestInfo | URL, init: RequestInit = {}) => {
        const tp = validTraceparent(wrapOptions.traceparent?.());
        const headers = new Headers(init.headers);
        if (tp && !headers.has("traceparent")) headers.set("traceparent", tp);
        const suffix = formatDiagnostics(buffer, { traceparent: tp, sessionId: wrapOptions.sessionId?.() });
        const body = attachToBody(init.body, suffix, maxLen);
        return baseFetch(input, { ...init, headers, body });
      };
    },
  };
}
