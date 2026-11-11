# Example agent

A minimal agent for Earful's report events: it verifies each signed webhook, ignores redeliveries,
works one report at a time, reads it through the triage API, asks `decide()` what to do and records
the decision (status, reason, the agent as actor) in the visitor's trace.

```bash
EARFUL_WEBHOOK_SECRET=whsec_... \
EARFUL_URL=https://shop.example/feedback/triage \
EARFUL_TOKEN=<a triage token of the agent's own> \
node server.mjs            # listens on 127.0.0.1:8790 (PORT to change); expose POST /events
```

Replace `decide()` in `server.mjs` with your rules or model. The guide, including how to keep a
model that reads strangers' reports safe: [docs/agents.md](../../docs/agents.md). The behaviour is
pinned by `test/agent.test.ts` (`pnpm vitest run --project unit examples/agent`).
