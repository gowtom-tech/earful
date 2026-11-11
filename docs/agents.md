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
    import { createTriageHandler, startEventRelay, withEvents } from "@earful/core";
    import { WebhookPublisher } from "@earful/webhook";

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

## Close the loop

If the agent's fixes are merged, put the report reference in the commit (ChooseLocal uses a
`Feedback: <ref>` trailer, and `Feedback-Trace: <trace id>`) and have your release mark those
reports `addressed`, linking the release: then every report ends in a decision someone can see,
and its trace runs from the visitor's click to the release that fixed it.

## Contributing

The example's contract is its test, `examples/agent/test/agent.test.ts`: read it before changing
the example, and add a case for any behaviour you add. Keep the example small and free of
dependencies beyond `@earful/webhook`: it is meant to be copied.
