# Earful + Next.js App Router Quickstart

A minimal, copy-paste Next.js App Router integration showing the full Earful loop:

1. **7 kB widget** (`<Earful />`) with opt-in scrubbed browser error & OpenTelemetry `traceparent` diagnostics (`@earful-dev/widget/diagnostics`).
2. **Self-owned ingestion route** (`POST /api/feedback`) storing reports in PostgreSQL and notifying Slack (or Discord).
3. **Bearer-protected triage route** (`/api/feedback/triage/*`) powering both:
   - **`earful mcp`** (Claude Code / Cursor / Codex reads reports & screenshots and opens fix PRs), and
   - **`earful ui`** (local web triage inbox at `http://127.0.0.1:4310`).

## 1. Install

```sh
npm install @earful-dev/core @earful-dev/postgres @earful-dev/react @earful-dev/widget @earful-dev/slack pg
```

## 2. Configure environment variables

```sh
DATABASE_URL=postgres://user:pass@localhost:5432/app
EARFUL_TRIAGE_TOKEN=$(openssl rand -hex 24)
# Optional notifications (pick Bot API for screenshot uploads, or SLACK_WEBHOOK_URL for text-only):
SLACK_BOT_TOKEN=xoxb-...
SLACK_CHANNEL_ID=C0123456789
```

## 3. Copy these files into your Next.js app

- `lib/earful.ts` — shared PostgreSQL store, file store, and notifier wiring
- `app/api/feedback/route.ts` — `POST /api/feedback` ingestion handler
- `app/api/feedback/triage/[[...path]]/route.ts` — `GET/POST /api/feedback/triage/*` triage API
- `app/feedback-widget.tsx` — client wrapper mounting `<Earful />` with opt-in diagnostics
- `app/layout.tsx` — mounts `<FeedbackWidget />` across all pages
- `.mcp.json` — connects Claude Code / Cursor / Codex to `earful mcp`

## 4. Triage from your AI coding agent or browser

```sh
export EARFUL_URL=http://localhost:3000/api/feedback/triage
export EARFUL_TOKEN="$EARFUL_TRIAGE_TOKEN"

# Browser inbox (local only, never exposes EARFUL_TOKEN to the browser):
npx @earful-dev/cli ui

# Or let Claude Code / Cursor triage directly via .mcp.json (`earful mcp`).
```
