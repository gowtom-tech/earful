# Earful Live Demo (Node.js)

A single-file, zero-framework demo server showing the full Earful loop locally:

1. **Web app + 7 KB widget** (`<earful-feedback>`) with opt-in [`@earful-dev/widget/diagnostics`](../../docs/privacy.md)
2. **Feedback + Triage APIs** (`/api/feedback` and `/api/triage`) backed by in-memory stores (or PostgreSQL when `DATABASE_URL` is set)
3. **Local triage inbox (`earful ui`)** and **MCP server (`earful mcp`)** for Claude Code / Cursor / Codex

## Run it in 10 seconds

From the repository root:

```sh
pnpm build
pnpm demo
```

Open `http://127.0.0.1:5288`, click **Apply promo** to trigger a real `502 Bad Gateway` + console error, then click **Feedback** (or **Report a bug**) and submit a report with a screenshot.

## Inspect the report in `earful ui`

In a second terminal:

```sh
EARFUL_URL=http://127.0.0.1:5288/api/triage \
EARFUL_TOKEN=earful-local-demo-token \
node packages/cli/dist/bin.js ui
```

Then open `http://127.0.0.1:4310` to browse reports, inspect inline screenshots and captured diagnostics, and update status.

## Connect a coding agent via `earful mcp`

```sh
EARFUL_URL=http://127.0.0.1:5288/api/triage \
EARFUL_TOKEN=earful-local-demo-token \
node packages/cli/dist/bin.js mcp
```

Or add the same command and environment variables to your `.mcp.json` / Claude Code / Cursor MCP config.
