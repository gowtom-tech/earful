# Writing an adapter

Adapters are small on purpose. Each is its own package, depends only on `@feedback-relay/core`
(as a peer) and on the client library it wraps (also a peer), and implements one interface from
[`packages/core/src/types.ts`](../packages/core/src/types.ts).

## A notifier

```ts
import { type FeedbackNotification, type Notifier, renderText } from "@feedback-relay/core";

export class MattermostNotifier implements Notifier {
  readonly name = "mattermost";
  constructor(private readonly webhookUrl: string | undefined) {}

  async notify(n: FeedbackNotification, signal?: AbortSignal): Promise<void> {
    if (!this.webhookUrl) return;
    try {
      await fetch(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: escapeForMattermost(renderText(n)) }),
        signal,
      });
    } catch (error) {
      console.warn("mattermost notification failed", error);
    }
  }
}
```

Rules every notifier follows:

1. **Never throw** for delivery problems. The report is already stored; log and return.
2. **Never put visitor text where the service acts on mentions or markup.** Escape it, or put it
   where mentions are inert (Discord embeds). Any ping is fixed text the host turned on.
3. Show the same facts as everyone else: use `notificationFields(n)` or `renderText(n)`.
4. If you cannot carry the files, say so (see the Slack notifier's note).
5. There is no reply email to leak: `FeedbackNotification` does not have one. Keep it that way.

The [Slack](../packages/slack/src/index.ts) and [email](../packages/email/src/index.ts) notifiers are
complete examples in under 80 lines each.

## A report store

Implement `FeedbackStore` (`save`) at least; implement `TriageStore` (list, find by short ref,
setStatus, anonymizeReporter) if you can. `save` must throw when the report was not stored, and
must refuse a second report with the same id.

## A file store

Implement `FileStore.save(reportId, files)`, returning `{ key, contentType, size }` per file in
order, with keys `{reportId}/{n}.{extension}` (n from 1). Storage must be private. `read` and
`delete` are optional but needed for triage tools and account deletion.

## Tests

Every store runs the shared conformance suite, so all stores behave the same:

```ts
import { triageStoreConformance, fileStoreConformance } from "@feedback-relay/test-support";

triageStoreConformance("MyStore", async () => new MyStore(/* a fresh table or collection */));
fileStoreConformance("MyFileStore", async () => new MyFileStore(/* a fresh bucket */));
```

Tests that need a real service are named `*.integration.test.ts` and run with
`pnpm test:adapters` against `docker-compose.test.yml`. They must fail, never skip, when the
service is missing. Add your service to the compose file and to the CI workflow.

## Checklist for a new package

- `packages/<name>/package.json` with `"source"`, `"types"` and `"default"` export conditions (copy
  an existing adapter), `peerDependencies` on core and the client library.
- `src/index.ts` with doc comments on everything exported.
- Unit tests, and conformance or integration tests.
- A line in the README's package table.
- A conventional commit: `feat(<name>): ...`.

## .NET

The same interfaces exist in `dotnet/src/FeedbackRelay.Core/Abstractions.cs` (`IFeedbackStore`,
`ITriageStore`, `IFileStore`, `INotifier`). Register yours with `AddStore`, `AddFileStore` or
`AddNotifier` on the builder `AddFeedbackRelay()` returns. Stores in both languages should write the
same schema so that a database can be shared.
