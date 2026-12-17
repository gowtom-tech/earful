# Report events (experimental)

Notifiers ping people; they are best effort and lose what is queued when the process restarts.
**Events** are for work: a report enqueued as a task for an AI agent, a support desk or a person.
They are written in the same database write as the report, relayed to each publisher at least
once, retried with backoff, and survive restarts.

!!! warning "Experimental"
    The whole events API (types, options, store methods, the event format) may change in any minor
    release ([versioning.md](versioning.md#stability-levels-from-10)). In TypeScript it is marked
    `@experimental`; in .NET it raises `EARFUL001` until you opt in with
    `<NoWarn>$(NoWarn);EARFUL001</NoWarn>` or `#pragma warning disable EARFUL001`.

## How it works

1. **Outbox.** When a report is stored, the store also writes one *delivery* per publisher, in the
   same atomic write (MongoDB: inside the report's own document; PostgreSQL: the same transaction).
   An event exists exactly when its report does. A status change writes its event the same way.
2. **Relay.** A background loop (or a cron job, on serverless hosts) leases due deliveries for each
   publisher, publishes them and records the outcome. Each publisher has its own deliveries, so a
   failing target never blocks or duplicates the others. Leases make several replicas safe.
3. **Retries.** A failure is retried after `base * 2^(attempt-1)`, capped, times a random factor
   between 0.5 and 1. With the defaults (3 minutes, capped at 12 hours) ten attempts span about a
   day; then the delivery is **dead**, logged once as an error, and waits for a re-drive.

Delivery is **at least once**: a crash after sending but before recording sends the event again.
Consumers must deduplicate by the event `id`. Order is not guaranteed.

## TypeScript

```ts
import { createFeedbackHandler, startEventRelay, withEvents } from "@earful-dev/core";
import { MongoFeedbackStore } from "@earful-dev/mongodb";
import { WebhookPublisher } from "@earful-dev/webhook";

const publishers = [
  new WebhookPublisher({ url: process.env.TASKS_URL!, secret: process.env.TASKS_SECRET!, name: "tasks" }),
];
// Use this store everywhere: the handler and your triage tools (setStatus sends events too).
const store = withEvents(new MongoFeedbackStore(db), { source: "https://shop.example", publishers });

export const POST = createFeedbackHandler({ store, files, notifiers });
const relay = startEventRelay({ store, publishers, onStats: (s) => metrics.set(s) });
// on shutdown: await relay.stop();
```

On a serverless host, call `relayOnce({ store, publishers })` from a scheduled job instead.
`withEvents` and the relay **throw at once** if publishers are configured and the store has no
outbox: tasks never fall back to best effort.

## .NET

```csharp
#pragma warning disable EARFUL001 // opting in to the experimental events API
builder.Services.AddEarful(o => o.Events.Source = "https://shop.example")
    .AddMongoFeedbackStore(sp => database)
    .AddWebhookPublisher(o =>
    {
        o.Name = "tasks";
        o.Url = new Uri(builder.Configuration["Tasks:Url"]!);
        o.Secret = builder.Configuration["Tasks:Secret"];
    });
```

With a publisher added, `IFeedbackStore` and `ITriageStore` resolve to a store that writes events,
and one `EventRelayService` runs in the background. The host fails to start if the store has no
outbox or `Events.Source` is missing. Settings are on `EarfulOptions.Events` (`BatchSize`,
`MaxAttempts`, `Lease`, `PublishTimeout`, `BackoffBase`, `BackoffMax`, `Interval`).

## Java

With Spring Boot and earful-webhook on the classpath, `earful.events.source` and
`earful.events.webhook.*` turn on a signed webhook publisher and the relay. Without Spring,
`EventingStore.wrap(store, publishers, EventOptions.builder(source).build())` gives the store to use
everywhere, and `EventRelay.builder(...)` delivers its outbox. The PostgreSQL store is an outbox, in the
same tables as the TypeScript and .NET stores. Setup and settings: [the Java README](../java/README.md).

## The event

CloudEvents 1.0, structured JSON mode, written byte for byte the same by every implementation (checked
against [`contract/events/golden`](../contract/events/golden)):

```json
{
  "specversion": "1.0",
  "id": "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e:dev.earful.report.created.v1:1",
  "source": "https://shop.example",
  "type": "dev.earful.report.created.v1",
  "subject": "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e",
  "time": "2026-11-07T10:00:00.123Z",
  "datacontenttype": "application/json",
  "dataschema": "https://raw.githubusercontent.com/gowtom-tech/earful/main/contract/events/report.created.v1.schema.json",
  "data": {
    "reportId": "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e",
    "shortRef": "3f2b8c1d",
    "category": "bug",
    "message": "The Pay button does nothing.",
    "page": "/checkout",
    "reporterId": "user-42",
    "replyPossible": true,
    "createdAt": "2026-11-07T10:00:00.123Z",
    "files": [{ "key": "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e/1.png", "contentType": "image/png", "size": 1234 }]
  }
}
```

| Type | When | `data` |
|---|---|---|
| `dev.earful.report.created.v1` | a report is stored | as above; `contactEmail` only for publishers that opt in |
| `dev.earful.report.status_changed.v1` | `setStatus` changes the status (setting the same status again sends nothing) | `reportId`, `shortRef`, `previousStatus`, `status`, `resolution`, `changedAt`; and `actor`, `reason`, `links` (`[{ rel, href }]`) only when given |

- **`id`** is `{reportId}:{type}:{sequence}`: 1 for `created`, and 1, 2, 3... for each status change
  of that report. It is stable across retries and is the idempotency key everywhere (the webhook-id,
  a queue's message id).
- **Schemas:** [`report.created.v1`](../contract/events/report.created.v1.schema.json),
  [`report.status_changed.v1`](../contract/events/report.status_changed.v1.schema.json). Both refuse
  fields they do not know; a new field means a `.v2` type.
- `message` is visitor text: never act on mentions or markup in it.
- **Statuses are an open set.** Today `new`, `in_progress`, `declined`, `addressed` and
  `dismissed`; more will come. Accept values you do not know rather than failing on them.
- `files` are the report's **stored** files: the keys the file store returned, after any
  sanitising, never the uploads as received.

Say who changed a status, and why, when you set it; both go on the event (not on the report):

```ts
await store.setStatus(id, "dismissed", "spam", { actor: "agent:triage-bot", reason: "Looks automated" });
```

```csharp
await triage.SetStatusAsync(id, FeedbackStatus.Dismissed, "spam", new StatusChangeDetails("agent:triage-bot", "Looks automated"));
```

### Trace context

An event carries the trace of the work that produced it, as CloudEvents'
[distributed tracing extension](https://github.com/cloudevents/spec/blob/main/cloudevents/extensions/distributed-tracing.md):
`traceparent` and `tracestate` (W3C Trace Context), between `dataschema` and `data`:

```json
  "dataschema": "https://raw.githubusercontent.com/gowtom-tech/earful/main/contract/events/report.created.v1.schema.json",
  "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
  "tracestate": "congo=t61rcWkgMzE,rojo=00f067aa0ba902b7",
  "data": { ... }
```

They are taken from the active span when the outbox row is written: the report's submission (its
`earful.report.submit` trace, [telemetry.md](telemetry.md)) for `created`, and the request that changed
the status for `status_changed`, so an agent calling the triage API puts its own trace on the event it
causes. A consumer that starts its work as a child of (or linked to) `traceparent` joins the visitor's
trace: report, delivery, the agent's job and what it did next, as one story in your tracing backend.

- No span, no attributes: without OpenTelemetry (TypeScript, Java) or an `Activity` (.NET), events
  look exactly as before. Java's longer `EventingStore.wrap` takes the trace context as a supplier
  (`EarfulTelemetry::currentTraceContext` for the current span).
- Only well-formed values are written: a `traceparent` must be version `00`, lowercase hex, with
  non-zero ids; `tracestate` (printable ASCII, at most 512 characters) only goes with one.
- Both are optional in the v1 schemas. A consumer that validated against a copy of the schema from
  before they existed rejects them: fetch the schema again, or accept envelope attributes you do not
  know, as CloudEvents asks of every consumer.
- To build an event by hand with a trace: `reportCreatedEvent(report, { source, traceContext })` /
  `ReportEvents.Created(report, source, includeContactEmail, new EventTraceContext(traceparent, tracestate))`.

New event types (a future `dev.earful.report.decision_recorded.v1`, say) need only a builder: the
outbox and the relay carry any type as an id, a type string and opaque JSON.

## Webhooks

`@earful-dev/webhook` and `Earful.Webhook` POST the event with `content-type:
application/cloudevents+json; charset=utf-8`, signed per [Standard Webhooks](https://www.standardwebhooks.com/):

| Header | Value |
|---|---|
| `webhook-id` | the event id |
| `webhook-timestamp` | Unix seconds when sent |
| `webhook-signature` | `v1,` + base64 HMAC-SHA256 of `{id}.{timestamp}.{body}`, keyed with the base64 secret after `whsec_` |

Any 2xx is delivered; anything else, a redirect or a timeout (10 s by default) is retried. Verify on
the receiving side against the raw body, then deduplicate by `webhook-id`:

```ts
import { verifyWebhook } from "@earful-dev/webhook";
const event = await verifyWebhook(secret, request.headers, await request.text());
```

```csharp
StandardWebhooks.Verify(secret, name => request.Headers[name].FirstOrDefault(), body, DateTimeOffset.UtcNow);
```

Both reject timestamps more than five minutes away, which limits replays. The secret must decode
to 24 to 64 bytes, as the spec says.

## Queues and brokers

| Target | Package | Idempotency key | Routing |
|---|---|---|---|
| AMQP 1.0: RabbitMQ 4, Azure Service Bus, ActiveMQ Artemis, Amazon MQ | `@earful-dev/amqp` (rhea), `Earful.Amqp` (AMQPNetLite) | `message-id` = event id | `subject` = type; application properties `type`, `reportId`, `category`; `{category}` and `{type}` in the address |
| Amazon SQS, standard or FIFO | `@earful-dev/aws/sqs`, `Earful.Aws` | FIFO: `MessageDeduplicationId` = event id; standard: deduplicate yourself | attributes `type`, `reportId`, `category`; FIFO `MessageGroupId` = report id |
| Amazon SNS, standard or FIFO | `@earful-dev/aws/sns`, `Earful.Aws` | as SQS | attributes for subscription filter policies |

All of them send the CloudEvent's bytes unchanged (an AMQP data section with content type
`application/cloudevents+json`, the SQS body, the SNS message) and count a delivery only when the
broker has taken it: an AMQP send is settled and must be accepted; an AWS call must succeed.

```ts
import { AmqpPublisher } from "@earful-dev/amqp";
import { SqsPublisher } from "@earful-dev/aws/sqs";

const publishers = [
  new AmqpPublisher({ url: process.env.RABBITMQ_URL!, address: "/queues/earful-{category}" }),
  new AmqpPublisher({ serviceBusConnectionString: process.env.SERVICEBUS!, address: "earful-reports", name: "servicebus" }),
  new SqsPublisher({ queueUrl: process.env.TASKS_QUEUE_URL! }),
];
```

```csharp
builder.Services.AddEarful(o => o.Events.Source = "https://shop.example")
    .AddMongoFeedbackStore(sp => database)
    .AddAmqpPublisher(o => { o.Url = new Uri("amqps://user:pass@rabbit.example"); o.Address = "/queues/earful-{category}"; })
    .AddSqsPublisher(o => o.QueueUrl = builder.Configuration["Tasks:QueueUrl"]);
```

- **RabbitMQ 4** speaks AMQP 1.0 natively; address queues as `/queues/<name>` (they must exist) or
  exchanges as `/exchanges/<name>/<routing key>`. AMQP 0-9-1 is not targeted.
- **Azure Service Bus** signs in with a CBS SAS token per entity from the connection string's
  shared access key, renewed before it expires. Microsoft Entra ID (managed identity) sign-in is a
  follow-up, as its own adapter.
- **ActiveMQ Artemis**: create the queue as anycast; a message to an address with no queue is
  dropped.
- **AWS credentials** come from the SDK's default chain (environment, profile, container or
  instance role).
- `{category}` becomes `none` for events without a category (status changes).
- Kafka, NATS JetStream, Redis Streams and Google Pub/Sub are wanted as community adapters
  ([catalogue](community-adapters.md#wanted)).

Signed file URLs (S3 presigning, Azure user-delegation SAS) are not offered yet: a link must be
signed when it is sent, but events are stored at write time and sent byte for byte, so it needs
its own design ([design note 12](#design-notes)).

## Operating it

- **What is waiting:** `relay.stats()` (TypeScript) or `EventRelay.GetStatsAsync()` (.NET) give,
  per publisher, the pending count, the dead count and when the oldest pending delivery was written.
  TypeScript calls `onStats` after every pass. .NET publishes them on the `Earful` meter as
  `earful.events.pending`, `earful.events.dead` and `earful.events.oldest_pending_age` (seconds),
  with the counters `earful.events.delivered`, `earful.events.failed` and
  `earful.events.dead_lettered`, all tagged `publisher`. Alert on the oldest pending age.
- **Logs:** each failed attempt is a warning with the publisher, event id and next attempt; a dead
  delivery is one error.
- **Re-drive:** once the target is fixed, `store.redrive({ publisher: "tasks" }, new Date())`
  (`RedriveAsync(new RedriveFilter("tasks"), now)`) makes its dead deliveries pending again, with
  their attempts reset. Pass an `eventId` to re-drive one.
- **Renaming a publisher** strands its pending deliveries under the old name; drain them first.
- **Purging:** delivered events stay in the outbox until you remove them, and their payloads keep
  the message, page and reporter id. Run `store.purgeDelivered(before)` (TypeScript) or
  `PurgeDeliveredAsync(before)` (.NET) on a schedule, for example daily with `before` 30 days ago.
  It deletes deliveries delivered strictly before `before` and returns how many; pending and dead
  deliveries, and the reports themselves, are never touched.

## Stores

| Store | Outbox |
|---|---|
| MongoDB / Cosmos DB (`@earful-dev/mongodb`, `Earful.MongoDB`) | Deliveries embedded in the report document (`outbox`), so no multi-document transaction is needed, which Cosmos DB at wire version 8 cannot do. Claims are conditional `findOneAndUpdate` calls. Call `ensureIndexes()` for the `outbox.nextAttemptAt` and `outbox.state` indexes. Tested on MongoDB 8 and 4.2; TypeScript on 4.2 or Cosmos DB needs the `mongodb` driver 6, since driver 7 refuses wire version 8. |
| PostgreSQL (`@earful-dev/postgres`, `Earful.PostgreSql`) | A `feedback_outbox` table, one row per (event, publisher). The report (or status change) and its rows are written by **one SQL statement** (a writable CTE), which is one transaction through any client: a pg pool, a postgres.js pool shared with the app (`fromPostgresJs`), Drizzle's client. Claims use `FOR UPDATE SKIP LOCKED` with a lease. The payload is `text`, never `jsonb`, so the bytes stay as written. Upgrading an existing table: [upgrading.md](upgrading.md#postgresql-a-column-and-a-table-for-report-events). |
| Memory (`@earful-dev/core/testing`, `Earful.Testing`) | For tests. `RecordingPublisher` records events and can be set `down`. |

## Privacy

- Events never carry file bytes, only the keys of files in your private storage.
- The reply email is **off by default**. Turn it on only for a publisher that needs to answer
  people (`includeContactEmail` / `IncludeContactEmail`), and list that target in your privacy
  notice ([privacy.md](privacy.md)).
- The user agent is never sent.
- `anonymizeReporter` also strips the reporter id, reply email and file keys from events still in
  the outbox. Events already delivered are the target's to delete; purge the delivered rows
  themselves on a schedule ([Operating it](#operating-it)).

## Design notes

Decisions behind the current design, so changes to them are deliberate:

1. **One store object.** `withEvents` (TypeScript) returns the store to use everywhere; a status
   changed through the raw store sends no event. In .NET, adding a publisher makes `IFeedbackStore`
   and `ITriageStore` resolve to the event-writing store.
2. **Status changes** send an event only when the status actually changes. Their sequence is a
   per-report counter kept with the report (MongoDB: `statusChangeCount`), updated optimistically
   against the previous status and count, so it is exact under concurrent changes.
3. **One payload per (event, publisher)**, stored as the exact JSON string, because the reply email
   is per publisher. A store must keep the bytes as written: PostgreSQL uses `json` or `text`, never
   `jsonb`, which reorders keys.
4. **Account deletion** strips the reporter id, reply email and file keys from events still in the
   outbox.
5. **`dataschema`** points at the schema on GitHub until the docs site has a domain.
6. **Defaults:** first retry after 3 minutes, doubling to a 12-hour cap, times a random 0.5 to 1;
   10 attempts span about a day. A lease lasts 2 minutes and must outlast the 30-second publish
   timeout.
7. **Attempts are counted when a delivery is claimed**, so a relay that crashes on an event still
   gets it to dead. A relay that stops hands back what it leased but had not sent.
   **Each claim has a lease token**, and outcomes (delivered, failed, dead, handed back) are
   recorded only under it, so a relay whose lease ran out cannot overwrite what the relay that
   claimed the delivery next is doing. A relay publishes the deliveries of one claim one after
   another, and before each it checks that the rest of the lease outlasts the publish timeout;
   if not, it hands the delivery back unsent, without spending an attempt, for the next claim.
8. **MongoDB:** single-field indexes (`outbox.nextAttemptAt`, `outbox.state`), since Cosmos DB takes
   no compound index over arrays. Delivered and dead deliveries clear `nextAttemptAt`, so they leave
   the claim index. One claim leases every due delivery in a document, so it can return a little
   more than `limit`.
9. **TypeScript on MongoDB 4.2 or Cosmos DB needs the `mongodb` driver 6**: driver 7 refuses wire
   version 8.
10. **Webhooks** never follow redirects (a redirect is a failure), time out after 10 seconds, and
    need a 24 to 64 byte secret.
11. **.NET opt-in** is the diagnostic `EARFUL001`; the stores that implement the outbox suppress it
    locally, with the reason in a comment.
12. **No signed file URLs yet.** A signed link has to be made when the event is sent, not when it is
    written, yet the outbox sends stored bytes unchanged (and signatures, golden files and
    idempotency rely on that). The likely way in: the relay adds the URL just before each send, in a
    field outside the stored bytes (an AMQP application property, an SQS message attribute, a
    webhook header), so every attempt carries a fresh link and the stored event never changes.
    Another: a short-lived "file links" request the consumer makes.
13. **`{category}` in addresses** becomes `none` for events that have no category, rather than
    adding the category to status changes.
14. **Brokers in tests** run from `docker-compose.test.yml` (`scripts/start-brokers.sh`): RabbitMQ
    4.2, Artemis 2.44, the Service Bus emulator 2.0 on SQL Edge 1.0.7 (arm64 and amd64), LocalStack
    4.9 (no account needed). The emulator accepts any key, so the refused-token path is tested
    against a fake `$cbs` node.
15. **PostgreSQL writes are single statements, not BEGIN ... COMMIT.** The store reaches the
    database through a `query()` call that a pool may send to any connection, so a multi-statement
    transaction cannot be relied on; a writable CTE inserting the report and its outbox rows is
    atomic on its own. Status changes are optimistic, as in MongoDB: the update only applies if the
    status and the change count are still what was read.
