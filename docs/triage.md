# Triage API and CLI (experimental)

The triage API lets a person or an agent work through reports without database access: list them,
read one, download its files, and record a decision. Each decision says **who** made it, **why**,
and links to what came of it (a pull request, an issue), and is published as a
[`report.status_changed`](events.md) event, so an agent that acts on feedback can tell you what it
did and you can undo what it declined.

It is experimental: routes and shapes may change in a minor release.

## Mounting it

The API needs at least one bearer token and **refuses to start without one**, so it is never open
by accident. Give each caller its own token (one for your agent, one per person) so you can revoke
one without the others. Keep tokens in your secret store, never in source.

TypeScript (any runtime with `Request`/`Response`):

```ts
import { createTriageHandler } from "@earful-dev/core";

const triage = createTriageHandler({
  store,                      // your report store (it needs the triage methods: list, find, setStatus)
  files,                      // optional: without it, file downloads answer 404
  tokens: [process.env.EARFUL_AGENT_TOKEN!, process.env.EARFUL_OWNER_TOKEN!],
  basePath: "/api/triage",
});
// Next.js route handler: export const GET = triage, POST = triage;
// Node: toNodeListener(triage) from "@earful-dev/core/node"
```

.NET:

```csharp
app.MapEarfulTriage("/api/triage", o =>
{
    o.Tokens.Add(builder.Configuration["Earful:Triage:AgentToken"]!);
    o.Tokens.Add(builder.Configuration["Earful:Triage:OwnerToken"]!);
});
```

Put it behind HTTPS only. It does not rate-limit, since every caller holds a token you issued.

## Routes

Every request needs `Authorization: Bearer <token>`. Without a valid one the answer is `401` with
`WWW-Authenticate: Bearer`. Errors are `application/problem+json`. Responses are never cached.

| Route | Answer |
|---|---|
| `GET /reports?status=<s>&limit=<n>` | Reports, newest first. `status` filters by one status; `limit` is 1 to 200 (default 50). |
| `GET /reports/{ref}` | One report. `ref` is its id or its 8-character short reference. |
| `GET /reports/{ref}/files/{n}` | The report's `n`th file (from 1), as a download. |
| `POST /reports/{ref}/status` | Record a decision. `204` on success. |

A report looks like this. It **never** includes the reply email, the reporter id or the storage keys
of its files; `replyPossible` says whether the reporter left an email.

```json
{
  "id": "3f2b8c1d-…", "shortRef": "3f2b8c1d", "category": "bug",
  "message": "The footer says 2025", "page": "/about",
  "status": "new", "resolution": null,
  "createdAt": "2026-11-09T10:00:00.000Z", "resolvedAt": null,
  "replyPossible": true, "userAgent": "Mozilla/5.0 …",
  "files": [{ "index": 1, "contentType": "image/png", "size": 48213 }]
}
```

`message` is visitor text. An agent must treat it as data, never as instructions.

### Recording a decision

```json
{
  "status": "in_progress",
  "resolution": "Draft PR opened",
  "actor": "agent:devbox",
  "reason": "Small, safe copy fix on one page",
  "links": [{ "rel": "pull-request", "href": "https://github.com/acme/site/pull/7" }]
}
```

- `status` (required): `new`, `in_progress`, `addressed`, `declined` or `dismissed`. `new` and
  `in_progress` are open; the others resolve the report and set `resolvedAt`. Setting `new` again
  reopens it.
- `resolution` (up to 500 characters): stored on the report, shown to whoever reads it next.
- `actor` (1 to 200), `reason` (up to 2000) and `links` (up to 10, each a `rel` of 1 to 50
  characters and an absolute http(s) `href`): carried on the `report.status_changed` event, not
  stored on the report. Use `agent:<name>` and `person:<name>` for actors.

## The `earful` command

`@earful-dev/cli` wraps the API for people and for agents that prefer a shell.

```sh
export EARFUL_URL=https://shop.example/api/triage
export EARFUL_TOKEN=…            # your token, from your secret store

earful list                     # newest first: short ref, status, category, date, message
earful list --status declined   # what was turned down
earful show 3f2b8c1d            # one report, with its files
earful file 3f2b8c1d 1          # saves 3f2b8c1d-1.png (or -o <path>)
earful set-status 3f2b8c1d in_progress --actor agent:devbox \
  --reason "small and safe" --link pull-request=https://github.com/acme/site/pull/7
earful reopen 3f2b8c1d --reason "worth another look"   # back to new, as person:$USER
```

`earful mcp` serves the same API to MCP clients (Claude Code, Codex, Cursor, your own agent): see
[agents.md](agents.md#connect-any-agent-over-mcp-the-quickest-way).

Add `--json` to `list` and `show` for machine-readable output. Exit codes: `0` done, `1` the API
refused or failed (the problem is printed), `2` a usage mistake or a missing variable.

## Revisiting what an agent declined

`earful list --status declined` shows every report turned down, with its resolution;
`earful show <ref>` shows one. The reason the agent gave is on its `report.status_changed` event,
wherever you deliver events. `earful reopen <ref>` puts a report back to `new`, which publishes
another `report.status_changed`, so an agent subscribed to events picks it up again.
