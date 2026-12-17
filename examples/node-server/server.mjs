// A complete end-to-end Earful demo server in one file:
//   pnpm build && pnpm demo
// Open http://127.0.0.1:5288, trigger a sample error, submit feedback in the widget,
// then inspect it with `earful ui` or your coding agent over `earful mcp`.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createFeedbackHandler, createTriageHandler } from "@earful-dev/core";
import { toNodeListener } from "@earful-dev/core/node";
import { MemoryFeedbackStore, MemoryFileStore } from "@earful-dev/core/testing";
import { DiscordNotifier } from "@earful-dev/discord";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 5288);
const triageToken = process.env.EARFUL_TOKEN ?? "earful-local-demo-token";
const require = createRequire(import.meta.url);

// Built package assets served directly to the browser with zero bundler.
const assets = {
  "/earful.js": readFileSync(require.resolve("@earful-dev/widget/earful.js")),
  "/diagnostics.js": readFileSync(require.resolve("@earful-dev/widget/diagnostics")),
  "/rules.js": readFileSync(require.resolve("@earful-dev/core/rules")),
};

async function stores() {
  if (!process.env.DATABASE_URL) {
    console.log("Storage:  in-memory (set DATABASE_URL for PostgreSQL)");
    return { store: new MemoryFeedbackStore(), files: new MemoryFileStore() };
  }
  const { default: pg } = await import("pg");
  const { PostgresFeedbackStore, PostgresFileStore } = await import("@earful-dev/postgres");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const store = new PostgresFeedbackStore(pool);
  const files = new PostgresFileStore(pool);
  await store.ensureSchema();
  await files.ensureSchema();
  console.log("Storage:  PostgreSQL");
  return { store, files };
}

const { store, files } = await stores();
const notifiers = process.env.DISCORD_WEBHOOK_URL
  ? [new DiscordNotifier({ webhookUrl: process.env.DISCORD_WEBHOOK_URL, mentionEveryone: false })]
  : [];

const feedback = toNodeListener(createFeedbackHandler({ store, files, appName: "Acme Checkout Demo", notifiers }));
const triage = toNodeListener(createTriageHandler({ store, files, tokens: [triageToken], basePath: "/api/triage" }));

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Acme Checkout — Earful Live Demo</title>
  <style>
    :root { color-scheme: light dark; --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #475569; --accent: #059669; --danger: #dc2626; --danger-bg: #fef2f2; }
    @media (prefers-color-scheme: dark) { :root { --bg: #09090b; --card: #18181b; --border: #27272a; --text: #f4f4f5; --muted: #a1a1aa; --danger: #f87171; --danger-bg: #2a1215; } }
    * { box-sizing: border-box; }
    body { margin: 0; font: 15px/1.55 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
    .shell { max-width: 780px; margin: 40px auto; padding: 0 20px; }
    header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 24px; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 18px; }
    .badge { font-size: 12px; font-weight: 600; color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); padding: 3px 10px; border-radius: 999px; }
    .grid { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 18px; }
    @media (max-width: 700px) { .grid { grid-template-columns: 1fr; } }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    h2 { margin: 0 0 12px; font-size: 15px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid var(--border); }
    .row.total { border-bottom: 0; font-weight: 700; padding-top: 12px; }
    .promo { display: flex; gap: 8px; margin-top: 14px; }
    input[type="text"] { flex: 1; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font: inherit; }
    button { padding: 8px 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--card); color: var(--text); font: inherit; font-weight: 600; cursor: pointer; }
    button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    .alert { display: none; margin-top: 14px; padding: 10px 12px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent); background: var(--danger-bg); color: var(--danger); font-size: 13px; }
    .alert.show { display: block; }
    label.toggle { display: flex; align-items: flex-start; gap: 10px; font-size: 13px; color: var(--muted); cursor: pointer; margin-top: 10px; }
    .status { margin-top: 14px; font-size: 13px; color: var(--muted); }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
  </style>
  <script type="importmap">{ "imports": { "@earful-dev/core/rules": "/rules.js" } }</script>
</head>
<body>
  <div class="shell">
    <header>
      <div class="brand">Acme Store <span class="badge">Earful Live Demo</span></div>
      <button class="primary" id="open-btn">Report a bug</button>
    </header>
    <div class="grid">
      <section class="card">
        <h1>Checkout</h1>
        <p style="margin:0 0 14px;color:var(--muted)">Try applying a promo code to trigger a real 502 error, then open the <strong>Feedback</strong> tab on the right edge.</p>
        <div class="row"><span>Pro Annual Plan</span><span>$199.00</span></div>
        <div class="row"><span>Team Add-on (3 seats)</span><span>$45.00</span></div>
        <div class="row total"><span>Total due</span><span>$244.00</span></div>
        <div class="promo">
          <input type="text" id="promo-code" value="SUMMER25" aria-label="Promo code">
          <button id="apply-promo">Apply promo</button>
        </div>
        <div class="alert" id="checkout-error" role="alert">
          <strong>502 Bad Gateway:</strong> Promo validation timed out (<code>POST /api/checkout</code>). Please try again or send feedback.
        </div>
      </section>
      <aside class="card">
        <h2>Optional agent context</h2>
        <p style="margin:0;font-size:13px;color:var(--muted)">Opt-in <code>@earful-dev/widget/diagnostics</code> attaches scrubbed JS errors, failed HTTP statuses, and the active OpenTelemetry <code>traceparent</code>.</p>
        <label class="toggle">
          <input type="checkbox" id="diag-toggle" checked>
          <span>Include recent console/network errors &amp; OTel traceparent with my feedback</span>
        </label>
        <div class="status">Captured events: <strong id="diag-count">0</strong></div>
      </aside>
    </div>
  </div>
  <earful-feedback id="earful" endpoint="/api/feedback"></earful-feedback>
  <script src="/earful.js"></script>
  <script type="module">
    import { createDiagnosticsCollector } from "/diagnostics.js";

    const widget = document.getElementById("earful");
    const toggle = document.getElementById("diag-toggle");
    const countEl = document.getElementById("diag-count");
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const baseFetch = globalThis.fetch.bind(globalThis);
    const collector = createDiagnosticsCollector();
    collector.install();

    const refreshCount = () => {
      countEl.textContent = String(collector.snapshot().length);
    };
    const syncDiagnostics = () => {
      widget.fetcher = toggle.checked ? collector.wrapFetcher(baseFetch, { traceparent: () => traceparent }) : undefined;
    };
    toggle.addEventListener("change", syncDiagnostics);
    syncDiagnostics();

    document.getElementById("open-btn").addEventListener("click", () => {
      window.dispatchEvent(new Event("earful:open"));
    });

    document.getElementById("apply-promo").addEventListener("click", async () => {
      const code = document.getElementById("promo-code").value || "SUMMER25";
      await fetch("/api/checkout?coupon=" + encodeURIComponent(code), { method: "POST" });
      console.error("CheckoutError: Promo gateway timed out for coupon " + code);
      document.getElementById("checkout-error").classList.add("show");
      refreshCount();
    });
  </script>
</body>
</html>`;

function handleDemoRequest(req, res) {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/api/feedback") return feedback(req, res);
  if (path === "/api/triage" || path.startsWith("/api/triage/")) return triage(req, res);
  if (path === "/api/checkout") {
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "Upstream promo gateway timed out" }));
  }
  if (Object.hasOwn(assets, path)) {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    return res.end(assets[path]);
  }
  if (path === "/api/reports" && store instanceof MemoryFeedbackStore) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify([...store.reports.values()]));
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  return res.end(page);
}

createServer(handleDemoRequest).listen(port, host, () => {
  const base = `http://${host}:${port}`;
  console.log(`\nEarful live demo running at ${base}`);
  console.log(`Triage API: ${base}/api/triage (token: ${triageToken})\n`);
  console.log("Open the local triage inbox in another terminal:");
  console.log(`  EARFUL_URL=${base}/api/triage EARFUL_TOKEN=${triageToken} node packages/cli/dist/bin.js ui`);
  console.log("\nOr start the MCP stdio server for Claude Code / Cursor:");
  console.log(`  EARFUL_URL=${base}/api/triage EARFUL_TOKEN=${triageToken} node packages/cli/dist/bin.js mcp\n`);
});
