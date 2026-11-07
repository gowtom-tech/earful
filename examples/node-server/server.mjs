// A complete server in one file: `pnpm build && node examples/node-server/server.mjs`, then open
// http://localhost:5288. Uses the built packages (dist), like an app installing them from npm would.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createFeedbackHandler } from "@feedback-relay/core";
import { toNodeListener } from "@feedback-relay/core/node";
import { MemoryFeedbackStore, MemoryFileStore } from "@feedback-relay/core/testing";
import { DiscordNotifier } from "@feedback-relay/discord";

const port = Number(process.env.PORT ?? 5288);
const require = createRequire(import.meta.url);
// The single-file widget build, served to the page as a plain <script>.
const widgetScript = readFileSync(require.resolve("@feedback-relay/widget/feedback-relay.js"));

async function stores() {
  if (!process.env.DATABASE_URL) {
    console.log("Reports are kept in memory (set DATABASE_URL to use PostgreSQL).");
    return { store: new MemoryFeedbackStore(), files: new MemoryFileStore() };
  }
  const { default: pg } = await import("pg");
  const { PostgresFeedbackStore, PostgresFileStore } = await import("@feedback-relay/postgres");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const store = new PostgresFeedbackStore(pool);
  const files = new PostgresFileStore(pool);
  await store.ensureSchema();
  await files.ensureSchema();
  console.log("Reports are kept in PostgreSQL.");
  return { store, files };
}

const { store, files } = await stores();
const feedback = toNodeListener(
  createFeedbackHandler({
    store,
    files,
    appName: "Example",
    notifiers: [new DiscordNotifier({ webhookUrl: process.env.DISCORD_WEBHOOK_URL, mentionEveryone: false })],
  }),
);

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>feedback-relay example</title>
  <style>body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; }</style>
</head>
<body>
  <h1>An ordinary page</h1>
  <p>The Feedback tab on the right edge is the widget. Send a report; the server logs where it went.</p>
  <p><button onclick="window.dispatchEvent(new Event('feedback-relay:open'))">Open it from a button</button></p>
  <feedback-relay endpoint="/api/feedback"></feedback-relay>
  <script src="/feedback-relay.js"></script>
</body>
</html>`;

createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/api/feedback") return feedback(req, res);
  if (path === "/feedback-relay.js") {
    res.setHeader("content-type", "text/javascript; charset=utf-8");
    return res.end(widgetScript);
  }
  if (path === "/api/reports" && store instanceof MemoryFeedbackStore) {
    // Example only: never expose reports without authentication in a real app.
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify([...store.reports.values()]));
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(page);
}).listen(port, () => console.log(`Example running at http://localhost:${port}`));
