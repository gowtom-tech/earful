# Writing an adapter

Adapters are small on purpose. Each is its own package, depends only on `@earful-dev/core`
(as a peer) and on the client library it wraps (also a peer), and implements one interface from
[`packages/core/src/types.ts`](../packages/core/src/types.ts).

Earful's adapters work like Testcontainers' modules: a small core, and an ecosystem of stores and
notifiers around it, some maintained here and many maintained by the people who need them. This
page is both the how-to and the guidelines for getting an adapter into the project. The guidelines
are adapted from Testcontainers'
[module contribution checklist](https://java.testcontainers.org/contributing/#contributing-new-modules)
and its [community modules](https://golang.testcontainers.org/modules/) model.

## In this repository, or your own?

Please [open a "New adapter" issue](https://github.com/gowtom-tech/earful/issues/new?template=new_adapter.yml)
before writing much code, so nobody's time is wasted. Ask yourself:

- Will a fair number of people use it? Is the technology popular or growing?
- Does it add value beyond a dozen lines in your own app? (A notifier that only POSTs JSON to a
  webhook may be better as a snippet in the docs.)
- Who will maintain it when the service's API changes, possibly after you have moved on?

**A community adapter** lives in your own repository and is published under your own name
(`earful-<technology>`, or your own scope; the `@earful-dev/` scope and the `Earful.` NuGet prefix are
reserved for this repository). You release it when you like and you support it. It follows the
same rules as the ones here, runs the same conformance suite, and is listed in the
[community adapter catalogue](community-adapters.md).

**An adapter in this repository** is released, tested and announced with the rest, and the
maintainers answer for it. That is more work for everyone (CI time, dependency updates, issues), so
it needs a maintainer to agree first, and its author is asked to help maintain it
([MAINTAINERS.md](../MAINTAINERS.md) lists adapter owners). New adapters here start
**Experimental** ([docs/versioning.md](versioning.md#stability-levels-from-10)).

## Guidelines

Every item needs judgement; **must** items are rarely negotiable, **should** items sometimes are.

Dependencies

- [ ] **Must** depend only on `@earful-dev/core` (or `Earful.Core`) and the client library it wraps,
  both as peer dependencies on npm, so users choose the client's version.
- [ ] **Must** use a client library whose licence lets Earful's users use it freely.
- [ ] **Should** add no other runtime dependency.

Behaviour

- [ ] **Must** keep data private: files in private storage, no public URLs, nothing sent to a third
  party beyond what the user configured ([docs/privacy.md](privacy.md)).
- [ ] **Must** follow the rules for its kind below (a notifier never throws for delivery; a store
  throws when it did not store).
- [ ] **Should** do the least surprising thing by default, and need no option for the common case.

API

- [ ] **Must** keep the client library's own types out of the public API where it can, so a client
  major release does not force an Earful major release.
- [ ] **Must** have a doc comment on everything exported; many people never read the docs page, so
  the editor's autocompletion should be enough.

Tests

- [ ] **Must** pass the shared conformance suite (stores), or test the notifier rules below.
- [ ] **Must** test against the real service (a container in `docker-compose.test.yml` and CI), not
  a mock of its client, for anything stored.

Documentation

- [ ] **Must** have a README with an overview, an install line, a usage example and the supported
  client versions.
- [ ] **Should** mention anything the service does to the visitor's text (formatting, mentions).

## A notifier

```ts
import { type FeedbackNotification, type Notifier, renderText } from "@earful-dev/core";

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

## An event publisher (experimental)

Publishers carry [report events](events.md) to a queue or task system. Unlike a notifier, a
publisher is part of a delivery guarantee:

```ts
import type { EventPublisher, OutboxEvent } from "@earful-dev/core";

export class NatsPublisher implements EventPublisher {
  readonly name = "nats"; // stable: deliveries are recorded under it
  constructor(private readonly js: JetStreamClient) {}

  async publish(event: OutboxEvent, signal: AbortSignal): Promise<void> {
    // Throw unless the broker confirmed it; the relay retries with backoff.
    await this.js.publish(`earful.${event.type}`, event.json, { msgID: event.id, signal });
  }
}
```

Rules every publisher follows:

1. **Throw when the event was not accepted** (no broker confirmation, a non-2xx answer, a
   timeout). Returning means delivered; it is never retried.
2. **Send `event.json` unchanged.** It is the exact CloudEvent both languages produce; sign or
   wrap these bytes, never re-serialise them.
3. **Use `event.id` as the idempotency key** the target understands (message id, deduplication id,
   `webhook-id`). Delivery is at least once.
4. **Honour the signal** (`AbortSignal`, or the `CancellationToken` in .NET): the relay's lease
   depends on it.
5. **Keep `name` stable.** Pending deliveries are recorded under it.
6. Leave `includeContactEmail` off by default; the host opts in per publisher.

Test the rules above, the retry after a failure, and the real target in a container (the
[webhook publisher](../packages/webhook/test/webhook.test.ts) is the example), including a target
that is down and then up, through the relay ([`amqp.integration.test.ts`](../packages/amqp/test/amqp.integration.test.ts)
does it with a TCP proxy that starts late). In .NET, implement `IEventPublisher` and register it
with `AddEventPublisher`. Put a broker's routing hints (type, report id, category) where the
broker can filter on them (message properties, attributes), never by changing the body. Kafka,
NATS, Redis Streams and Google Pub/Sub publishers are [wanted](community-adapters.md#wanted).

## A report store

Implement `FeedbackStore` (`save`) at least; implement `TriageStore` (list, find by short ref,
setStatus, anonymizeReporter) if you can. `save` must throw when the report was not stored, and
must refuse a second report with the same id.

To carry events, also implement `OutboxStore` (experimental): the deliveries must be written in the
**same atomic write** as the report or status change (a transaction, or the same document), and a
claim must never hand one delivery to two relays at once. Each claim returns a lease token, and
the outcomes (`markDelivered`, `markFailed`, `markDead`, `release`) apply only while the delivery is
still pending under that token. Run `outboxStoreConformance` from
`@earful-dev/test-support`, and in .NET derive from `OutboxStoreTests`.

## A file store

Implement `FileStore.save(reportId, files)`, returning `{ key, contentType, size }` per file in
order, with keys `{reportId}/{n}.{extension}` (n from 1). Storage must be private. `read` and
`delete` are optional but needed for triage tools and account deletion.

## A file sanitizer or a scanner

Both are experimental (`@experimental`, `[Experimental("EARFUL001")]`) and run on every file after
Earful's own structural sanitizer ([attachment security](attachment-security.md)).

- `FileSanitizer.sanitize(file, { limits })` returns the file to keep, **of the same kind** (Earful
  re-sniffs it and withholds it otherwise). Throw when you cannot: the file is then withheld, never
  passed on unsanitized. A decoder must honour `limits.maxPixels` itself, as a second line behind the
  header check. `@earful-dev/sharp` and `Earful.SkiaSharp` are complete examples.
- `FileScanner.scan(file, signal)` answers `clean`, `infected` or `error`, and should not throw
  (a throw counts as `error`). Honour the signal: Earful gives each scan a time limit. Earful fails
  closed, so never answer `clean` when you could not scan. `@earful-dev/clamav` and `Earful.ClamAV` are
  complete examples.
- Test against real files and, for a scanner, the real service (EICAR for antivirus).

## Tests

Every store runs the shared conformance suite, so all stores behave the same:

```ts
import { triageStoreConformance, fileStoreConformance } from "@earful-dev/test-support";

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

The same interfaces exist in `dotnet/src/Earful.Core/Abstractions.cs` (`IFeedbackStore`,
`ITriageStore`, `IFileStore`, `INotifier`). Register yours with `AddStore`, `AddFileStore` or
`AddNotifier` on the builder `AddEarful()` returns. Stores in both languages should write the
same schema so that a database can be shared.
