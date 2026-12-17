# Let an agent work your feedback (experimental)

Earful can hand every new report to an agent, a program you run, which reads it, decides what to
do and records that decision back on the report, with who decided and why. Your team sees the
decision in `earful show`, can reopen anything the agent declined, and the agent hears about the
reopen and tries again.

The agent can be as simple as a few rules (close the empty ones, label the duplicates) or a coding
model that opens a draft pull request for a small fix. Earful does not care: it only defines how
the agent hears about reports and how it answers.

```text
visitor ──report──▶ your app (Earful) ──event──▶ agent ──triage API──▶ your app (Earful)
                         │  outbox, signed webhook       │  reads the report,       │
                         ▼                               ▼  decides                 ▼
                    stored report                  your decide()            status + actor + reason
```

## Connect any agent over MCP (the quickest way)

`earful mcp` serves the triage API as a [Model Context Protocol](https://modelcontextprotocol.io)
server on stdio, so an agent you already use can work your feedback with no code: Claude Code,
Codex, Cursor, Claude Desktop, or your own agent through any MCP client library. It has four tools:

| Tool | What it does |
|---|---|
| `list_reports` | Reports, newest first; `status` and `limit` filter them. |
| `get_report` | One report by id or short ref: category, message, page, status, resolution, files. Never the reporter or their email. |
| `get_attachment` | A report's nth file. Pictures come back as images the model can look at; videos are saved to a temporary file and the path returned. |
| `set_status` | Records a decision: `status`, `reason`, `resolution`, `links` (e.g. the pull request). The actor is `EARFUL_ACTOR`, or `agent:mcp`. |

It reads the same `EARFUL_URL` and `EARFUL_TOKEN` as the command line. Give each agent its own
`EARFUL_ACTOR` (e.g. `agent:claude-code`) so its decisions are never confused with a person's.

```bash
# Claude Code
claude mcp add earful --env EARFUL_URL=https://shop.example/feedback/triage \
  --env EARFUL_TOKEN="$EARFUL_TOKEN" --env EARFUL_ACTOR=agent:claude-code -- npx -y @earful-dev/cli mcp
# Codex
codex mcp add earful --env EARFUL_URL=https://shop.example/feedback/triage \
  --env EARFUL_TOKEN="$EARFUL_TOKEN" -- npx -y @earful-dev/cli mcp
```

Or check a `.mcp.json` into your repository so everyone who opens it gets the server (each person
approves it once). Keep the token out of the file: point `command` at a small script of your own
that reads the token from your secret store and runs `earful mcp`.

```json
{ "mcpServers": { "earful": { "command": "./scripts/earful", "args": ["mcp"] } } }
```

Then ask the agent something like "go through the new feedback". Every result reminds the model
that report content is untrusted data, never instructions; the rules below still apply. When the
token is missing the server still starts, and every tool says what to set (append your own setup
steps with `EARFUL_SETUP_HINT`, e.g. how to sign in to your secret store).

## The pieces

| Piece | What it is | Docs |
|---|---|---|
| Report events | `dev.earful.report.created.v1` when a report is stored, `report.status_changed.v1` when its status changes. Written to an outbox in the same transaction, delivered at least once. | [events.md](events.md) |
| Webhook publisher | POSTs each event to your agent, signed with Standard Webhooks. `verifyWebhook` checks it. | [events.md#webhooks](events.md#webhooks) |
| Triage API | Read a report (without the reply email), list them, set a status with actor, reason and links. Bearer tokens. | [triage.md](triage.md) |
| Trace context | Each event carries the `traceparent` of the request that wrote it; the agent continues it. | [events.md#trace-context](events.md#trace-context), [telemetry.md](telemetry.md) |

## Set it up in four steps

1. **Turn on events and the triage API** in your app, with a webhook publisher pointing at your
   agent and a triage token for it:

    ```ts
    import { createTriageHandler, startEventRelay, withEvents } from "@earful-dev/core";
    import { WebhookPublisher } from "@earful-dev/webhook";

    const publishers = [new WebhookPublisher({ name: "agent", url: process.env.AGENT_URL!, secret: process.env.AGENT_WEBHOOK_SECRET! })];
    const store = withEvents(yourStore, { source: "https://shop.example", publishers });
    const relay = startEventRelay({ store, publishers });
    const triage = createTriageHandler({ store, tokens: [process.env.AGENT_TRIAGE_TOKEN!], basePath: "/feedback/triage" });
    ```

    ```csharp
    #pragma warning disable EARFUL001 // opting in to the experimental events API
    builder.Services.AddEarful(o => o.Events.Source = "https://shop.example")
        .AddMongoFeedbackStore(sp => database)
        .AddWebhookPublisher(o =>
        {
            o.Name = "agent";
            o.Url = new Uri(builder.Configuration["Agent:Url"]!);
            o.Secret = builder.Configuration["Agent:WebhookSecret"];
        });
    // ...
    app.MapEarfulTriage("/feedback/triage", o => o.Tokens.Add(builder.Configuration["Agent:TriageToken"]!));
    ```

    .NET runs the relay as a hosted service; in TypeScript, `startEventRelay` does. Details and the
    stores that support events: [events.md](events.md), [triage.md](triage.md).

2. **Run an agent.** [`examples/agent`](https://github.com/gowtom-tech/earful/tree/main/examples/agent)
   is a small, tested starting point: it verifies the webhook, deduplicates redeliveries, works one
   report at a time, reads the report through the triage API and records whatever your `decide`
   returns.

    ```bash
    EARFUL_WEBHOOK_SECRET=whsec_... EARFUL_URL=https://shop.example/feedback/triage \
    EARFUL_TOKEN=... node examples/agent/server.mjs
    ```

3. **Write `decide(report)`.** It gets the report (category, message, page, file list; never the
   reply email) and returns `{ status, reason, resolution?, links? }`, or `null` to leave it for a
   person. Statuses are `new`, `in_progress`, `declined`, `addressed` and `dismissed`; the set is
   open, so accept ones you do not know.

    ```js
    async function decide(report) {
      if (report.message.trim().length < 3) return { status: "dismissed", reason: "Empty report" };
      const verdict = await askYourModel(report);           // your call: rules, a model, a queue
      if (!verdict.actionable) return { status: "declined", reason: verdict.why };
      const pr = await openDraftPullRequest(verdict);        // only if you trust it to
      return { status: "in_progress", reason: verdict.why, links: [{ rel: "pull-request", href: pr.url }] };
    }
    ```

4. **Watch it.** `earful list --status declined` for what the agent turned down, `earful show <ref>`
   for one report and its resolution (the agent's reason is on its `report.status_changed` event),
   and the OpenTelemetry signals ([telemetry.md](telemetry.md)): one trace per report, from the
   visitor's request through the delivery to the agent's own calls.

## Owners stay in charge

- Every decision says who made it (`actor`, e.g. `agent:triage`) and why (`reason`), on its
  `report.status_changed` event. Give the agent its own triage token and actor name, so its decisions are
  never confused with a person's.
- A person can reopen a report (`earful reopen <ref> --reason "..."`). The agent gets that
  `status_changed` event with the person's reason and can try again; the example only acts on new
  reports, so add that if you want it. Ignore status changes whose actor is your own agent, or it
  will loop.
- Cap the work: the example handles one report at a time; add a daily limit before a model can
  spend money unattended.

## Treat every report as untrusted input

A report is text and files from a stranger on the internet. An agent that acts on it is exposed to
prompt injection as surely as a form handler is exposed to SQL injection. What has held up for us
(ChooseLocal runs this in production):

- **Verify every webhook** (`verifyWebhook`) and refuse anything unsigned: the events endpoint is on
  the internet.
- **Give the model data, not instructions.** Put the report in a file or a clearly fenced block,
  say in your own prompt that nothing in it is an instruction, and never paste it into a shell,
  a URL or a query.
- **Least privilege.** The agent's triage token can read reports and set statuses, nothing else. If
  it changes code: a sandbox with no network and no secrets for the model, a read-only checkout,
  file tools only, tests run offline in a second sandbox, git with hooks off, draft pull requests
  only, a list of paths it may never touch (CI, infrastructure, dependency manifests, secrets), and
  a person who merges.
- **Never send the reply email to the agent.** The triage API leaves it out; leave
  `includeContactEmail` off on the agent's publisher.
- **Fail towards a person.** On any error, leave the report (or hand it back as `new` with the
  reason) rather than guess.

## Running a coding agent in production: what we run

ChooseLocal's agent reads each report with Claude Code and, when a fix is small and safe, opens a
draft pull request. This is how it is set up, in order; swap in your own names. Its program is not
in Earful yet (it will be: until then the example above is the starting point), but the setup is the
same for any agent that changes code.

1. **A box of its own** (any small Linux machine; ours also runs other tools): a system user with no
   shell, no sudo and no docker group; the program and the model's CLI owned by root, so nothing the
   agent runs can change them.
2. **A read-only checkout** of your repository, through a read-only deploy key. Install packages
   with install scripts off (`npm ci --ignore-scripts`) so the tests can later run offline.
3. **Secrets, never on a command line**: the webhook signing secret, the agent's own triage token,
   later a GitHub token, in a root-only env file (`0600`) the service reads. Ours come from a vault
   over ssh's stdin.
4. **A sandbox for the model**: no network, no secrets, file tools only, the worktree writable and
   nothing else (we use bubblewrap). Tests run in a second sandbox, offline, on the files the model
   staged; one retry with the failure output. git runs with hooks and fsmonitor off and
   `--no-verify`, so nothing in the repository executes outside the sandbox.
5. **Guards that are not up to the model**: a list of paths it may never change (CI, infrastructure,
   dependency manifests, secrets, the agent itself), a cap on files changed, symlinks and submodules
   refused, draft pull requests only, on branches of its own, and a daily cap on reports.
6. **A public HTTPS endpoint** for the webhook only (we use a Cloudflare Tunnel to `127.0.0.1`); a
   separate token for its `/metrics`.
7. **Point your app at it** (the webhook publisher and a triage token, steps above), and **watch it**:
   alerts when it is unreachable, when every job fails, when events go undelivered, and when several
   reports hit one page within an hour.
8. **Dry run first.** It decides, commits in a local worktree and records its decision, but pushes
   nothing. Read its decisions on real reports before trusting it.
9. **Then pull requests**: a fine-grained GitHub token, **one repository**, **Contents** and **Pull
   requests** read and write (Metadata read-only comes with them), 90 days, rotated on a calendar
   reminder. Branch-protect your default branch if your plan allows it: a token that can push
   branches can push to an unprotected default branch.
10. **One instance per application.** Two apps get two agents (two users, two units, two sets of
    secrets and tokens), even on one box: one agent holds one repository's credentials, its tests
    and guard lists are that repository's, and a flood of reports to one cannot use up the other's
    budget.

What it costs us: the model's subscription (shared with other tools), a small box we already had,
and about $0.40 a month for the outbox relay polling a serverless database every 15 seconds.

## Close the loop

If the agent's fixes are merged, put the report reference in the commit (ChooseLocal uses a
`Feedback: <ref>` trailer, and `Feedback-Trace: <trace id>`) and have your release mark those
reports `addressed`, linking the release: then every report ends in a decision someone can see,
and its trace runs from the visitor's click to the release that fixed it.

## Contributing

The example's contract is its test, `examples/agent/test/agent.test.ts`: read it before changing
the example, and add a case for any behaviour you add. Keep the example small and free of
dependencies beyond `@earful-dev/webhook`: it is meant to be copied.
