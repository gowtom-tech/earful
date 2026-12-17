import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";

/** Options for the local `earful ui` HTTP handler. */
export interface UiOptions {
  env: Record<string, string | undefined>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
  version?: string;
}

const SAFE_REF = /^[0-9A-Za-z-]{1,64}$/;
const MAX_BODY_BYTES = 64 * 1024;
const UI_CSP =
  "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'";

const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Earful — Local Triage Inbox</title>
<style>
  :root { color-scheme: light dark; --bg: #fafafa; --card: #fff; --border: #e4e4e7; --text: #18181b; --muted: #52525b; --accent: #059669; }
  @media (prefers-color-scheme: dark) { :root { --bg: #09090b; --card: #18181b; --border: #27272a; --text: #f4f4f5; --muted: #a1a1aa; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
  header { display: flex; gap: 12px; align-items: center; padding: 12px 16px; border-bottom: 1px solid var(--border); background: var(--card); }
  header h1 { margin: 0; font-size: 16px; }
  nav { display: flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
  button, select, input, textarea { font: inherit; color: inherit; background: var(--card); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; }
  button { cursor: pointer; }
  button.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  main { display: grid; grid-template-columns: 340px 1fr; min-height: calc(100vh - 54px); }
  @media (max-width: 760px) { main { grid-template-columns: 1fr; } }
  aside { border-right: 1px solid var(--border); overflow-y: auto; }
  .item { display: block; width: 100%; text-align: left; border: 0; border-bottom: 1px solid var(--border); border-radius: 0; padding: 12px 14px; background: transparent; }
  .item:hover, .item.selected { background: color-mix(in srgb, var(--accent) 12%, transparent); }
  .meta { font-size: 12px; color: var(--muted); display: flex; gap: 8px; }
  .detail { padding: 18px 22px; max-width: 820px; }
  .msg { white-space: pre-wrap; padding: 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); }
  .resolution { margin: 10px 0 12px; padding: 10px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent); background: color-mix(in srgb, var(--accent) 10%, transparent); font-size: 13.5px; }
  .files { display: flex; flex-wrap: wrap; gap: 12px; margin: 14px 0; }
  .files img, .files video { max-width: 100%; max-height: 360px; border-radius: 8px; border: 1px solid var(--border); }
  form { display: grid; gap: 10px; max-width: 480px; margin-top: 16px; }
  .error { color: #dc2626; }
</style>
</head>
<body>
<header>
  <h1>Earful Inbox</h1>
  <nav id="filters"></nav>
</header>
<main>
  <aside id="list"></aside>
  <section class="detail" id="detail"><p class="meta">Select a report to inspect.</p></section>
</main>
<script>
const STATUSES = ["all", "new", "in_progress", "addressed", "declined", "dismissed"];
let currentStatus = "new";
let selectedRef = null;
const el = (tag, props = {}, text = "") => { const n = document.createElement(tag); Object.assign(n, props); if (text) n.textContent = text; return n; };

function renderFilters() {
  const nav = document.getElementById("filters");
  nav.replaceChildren(...STATUSES.map((s) => {
    const b = el("button", { className: s === currentStatus ? "active" : "" }, s);
    b.onclick = () => { currentStatus = s; renderFilters(); loadList(); };
    return b;
  }));
}

async function loadList() {
  const list = document.getElementById("list");
  list.replaceChildren(el("p", { className: "meta", style: "padding:12px" }, "Loading..."));
  const q = currentStatus === "all" ? "?limit=100" : "?status=" + encodeURIComponent(currentStatus) + "&limit=100";
  const res = await fetch("/api/reports" + q);
  if (!res.ok) { list.replaceChildren(el("p", { className: "error", style: "padding:12px" }, "Failed to load reports (" + res.status + ")")); return; }
  const reports = await res.json();
  if (!reports.length) { list.replaceChildren(el("p", { className: "meta", style: "padding:12px" }, "No reports.")); return; }
  list.replaceChildren(...reports.map((r) => {
    const btn = el("button", { className: "item" + (r.shortRef === selectedRef ? " selected" : "") });
    btn.append(
      el("div", { className: "meta" }, [r.shortRef, r.category, r.status, r.page || ""].filter(Boolean).join(" · ")),
      el("div", {}, (r.message || "").slice(0, 120))
    );
    btn.onclick = () => loadDetail(r.shortRef);
    return btn;
  }));
}

async function loadDetail(ref) {
  selectedRef = ref;
  const box = document.getElementById("detail");
  box.replaceChildren(el("p", { className: "meta" }, "Loading " + ref + "..."));
  const res = await fetch("/api/reports/" + encodeURIComponent(ref));
  if (!res.ok) { box.replaceChildren(el("p", { className: "error" }, "Failed to load report (" + res.status + ")")); return; }
  const r = await res.json();
  const filesDiv = el("div", { className: "files" });
  for (const f of r.files || []) {
    const src = "/api/reports/" + encodeURIComponent(ref) + "/files/" + f.index;
    filesDiv.append(f.contentType.startsWith("video/") ? el("video", { src, controls: true }) : el("img", { src, alt: "Attachment " + f.index }));
  }
  const form = el("form");
  const select = el("select");
  for (const s of STATUSES.slice(1)) select.append(el("option", { value: s, selected: s === r.status }, s));
  const reason = el("input", { placeholder: "Reason (optional)" });
  const resolution = el("textarea", { rows: 2, placeholder: "Resolution note (optional)", value: r.resolution || "" });
  const save = el("button", { type: "submit", className: "active" }, "Update status");
  const note = el("p", { className: "meta" });
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const out = await fetch("/api/reports/" + encodeURIComponent(ref) + "/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: select.value, reason: reason.value || undefined, resolution: resolution.value || undefined }),
    });
    note.textContent = out.ok ? "Saved." : "Error (" + out.status + ")";
    if (out.ok) { await loadList(); await loadDetail(ref); }
  };
  form.append(select, reason, resolution, save, note);
  const parts = [
    el("h2", {}, r.shortRef + " — " + r.category + " (" + r.status + ")"),
    el("p", { className: "meta" }, "Page: " + (r.page || "—") + " · Reply email on file: " + (r.replyPossible ? "yes" : "no")),
  ];
  if (r.resolution) parts.push(el("div", { className: "resolution" }, "Resolution: " + r.resolution));
  parts.push(el("div", { className: "msg" }, r.message), filesDiv, form);
  box.replaceChildren(...parts);
}
renderFilters();
loadList();
</script>
</body>
</html>
`;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}

function resolveUpstream(env: Record<string, string | undefined>): { url: string; token: string } | { error: string } {
  const url = env.EARFUL_URL?.replace(/\/+$/, "");
  const token = env.EARFUL_TOKEN?.trim();
  if (!url) return { error: "EARFUL_URL is not set: set it to your app's triage API URL." };
  if (!token) return { error: "EARFUL_TOKEN is not set: set it to a triage token your app accepts." };
  return { url, token };
}

function isSameOriginPost(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:") return false;
    if (parsed.host === host) return true;
    const [, hostPort = "80"] = host.split(":");
    const originPort = parsed.port || "80";
    return (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && originPort === hostPort;
  } catch {
    return false;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function proxyJson(res: ServerResponse, upstream: Response): Promise<void> {
  const text = await upstream.text();
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

async function proxyList(
  searchParams: URLSearchParams,
  upstream: { url: string; token: string },
  options: UiOptions,
  res: ServerResponse,
): Promise<void> {
  const query = new URLSearchParams();
  for (const key of ["status", "limit"] as const) {
    const val = searchParams.get(key);
    if (val) query.set(key, val);
  }
  const qs = query.toString();
  const reply = await options.fetch(`${upstream.url}/reports${qs ? `?${qs}` : ""}`, {
    method: "GET",
    headers: { authorization: `Bearer ${upstream.token}` },
  });
  await proxyJson(res, reply);
}

async function proxyFile(
  rawRef: string,
  rawIndex: string,
  upstream: { url: string; token: string },
  options: UiOptions,
  res: ServerResponse,
): Promise<void> {
  const ref = decodeURIComponent(rawRef);
  const index = Number.parseInt(rawIndex, 10);
  if (!SAFE_REF.test(ref) || index < 1) return sendJson(res, 400, { error: "Invalid report ref or file index" });
  const reply = await options.fetch(`${upstream.url}/reports/${encodeURIComponent(ref)}/files/${index}`, {
    method: "GET",
    headers: { authorization: `Bearer ${upstream.token}` },
  });
  if (!reply.ok) return proxyJson(res, reply);
  const bytes = Buffer.from(await reply.arrayBuffer());
  res.writeHead(200, {
    "content-type": reply.headers.get("content-type") ?? "application/octet-stream",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'",
  });
  res.end(bytes);
}

async function proxyDetail(
  rawRef: string,
  upstream: { url: string; token: string },
  options: UiOptions,
  res: ServerResponse,
): Promise<void> {
  const ref = decodeURIComponent(rawRef);
  if (!SAFE_REF.test(ref)) return sendJson(res, 400, { error: "Invalid report ref" });
  const reply = await options.fetch(`${upstream.url}/reports/${encodeURIComponent(ref)}`, {
    method: "GET",
    headers: { authorization: `Bearer ${upstream.token}` },
  });
  await proxyJson(res, reply);
}

async function handleApiGet(
  pathname: string,
  searchParams: URLSearchParams,
  upstream: { url: string; token: string },
  options: UiOptions,
  res: ServerResponse,
): Promise<void> {
  if (pathname === "/api/reports") return proxyList(searchParams, upstream, options, res);
  const fileMatch = /^\/api\/reports\/([^/]+)\/files\/(\d+)$/.exec(pathname);
  if (fileMatch) return proxyFile(fileMatch[1] ?? "", fileMatch[2] ?? "", upstream, options, res);
  const detailMatch = /^\/api\/reports\/([^/]+)$/.exec(pathname);
  if (detailMatch) return proxyDetail(detailMatch[1] ?? "", upstream, options, res);
  sendJson(res, 404, { error: "Not found" });
}

async function handleStatusPost(
  pathname: string,
  req: IncomingMessage,
  upstream: { url: string; token: string },
  options: UiOptions,
  res: ServerResponse,
): Promise<void> {
  if (!isSameOriginPost(req)) return sendJson(res, 403, { error: "Cross-origin request rejected" });
  const match = /^\/api\/reports\/([^/]+)\/status$/.exec(pathname);
  if (!match) return sendJson(res, 404, { error: "Not found" });
  const ref = decodeURIComponent(match[1] ?? "");
  if (!SAFE_REF.test(ref)) return sendJson(res, 400, { error: "Invalid report ref" });
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { error: "Expected JSON body" });
  const actor =
    typeof body.actor === "string" && body.actor.trim() ? body.actor : options.env.EARFUL_ACTOR || `person:${options.env.USER || "local"}`;
  const reply = await options.fetch(`${upstream.url}/reports/${encodeURIComponent(ref)}/status`, {
    method: "POST",
    headers: { authorization: `Bearer ${upstream.token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ ...body, actor }),
  });
  await proxyJson(res, reply);
}

/** Creates an HTTP request handler serving the local Earful triage inbox UI and API proxy. */
export function createUiHandler(options: UiOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && parsed.pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "content-security-policy": UI_CSP,
      });
      res.end(UI_HTML);
      return;
    }

    const upstream = resolveUpstream(options.env);
    if ("error" in upstream) return sendJson(res, 503, { error: upstream.error });

    if (req.method === "GET") return handleApiGet(parsed.pathname, parsed.searchParams, upstream, options, res);
    if (req.method === "POST") return handleStatusPost(parsed.pathname, req, upstream, options, res);
    sendJson(res, 404, { error: "Not found" });
  };
}

/** Parses `earful ui [--port <n>]` args and starts the loopback-only HTTP server. */
export async function startUiServer(argv: string[], options: UiOptions): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { port: { type: "string", default: "4310" } }, allowPositionals: false });
  const port = Number.parseInt(values.port ?? "4310", 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${values.port}`);
  const handler = createUiHandler(options);
  const server = http.createServer((req, res) => {
    void handler(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actual = (server.address() as AddressInfo).port;
  console.error(`Earful triage UI listening at http://127.0.0.1:${actual}`);
  await new Promise<void>((resolve) => {
    const close = () => server.close(() => resolve());
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  });
}
