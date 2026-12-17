# Adapter catalogue

Stores, notifiers and event publishers for Earful, in one place. Modelled on the Testcontainers
[modules catalogue](https://testcontainers.com/modules/), which lists core, official (vendor) and
community modules side by side.

**Maintained here** adapters are released and supported with Earful itself. **Community** adapters
live in their authors' repositories; their authors release and support them. A listing means the
adapter met the criteria below when it was added, not that the Earful maintainers have reviewed its
code: read it before you trust it with your users' reports.

## Maintained here

| Adapter | Kind | TypeScript | .NET | Stability |
|---|---|---|---|---|
| PostgreSQL | Report store, file store | [`@earful-dev/postgres`](../packages/postgres) | `Earful.PostgreSql` (report store) | 0.x |
| MongoDB / Azure Cosmos DB | Report store | [`@earful-dev/mongodb`](../packages/mongodb) | `Earful.MongoDB` | 0.x |
| S3-compatible (AWS, R2, MinIO, B2) | File store | [`@earful-dev/s3`](../packages/s3) | | 0.x |
| Azure Blob | File store | [`@earful-dev/azure-blob`](../packages/azure-blob) | `Earful.AzureBlob` | 0.x |
| Discord | Notifier | [`@earful-dev/discord`](../packages/discord) | `Earful.Discord` | 0.x |
| Slack | Notifier | [`@earful-dev/slack`](../packages/slack) | | 0.x |
| Email (bring your own sender) | Notifier | [`@earful-dev/email`](../packages/email) | | 0.x |
| In-memory (tests) | Report store, file store, notifier | `@earful-dev/core/testing` | `Earful.Testing` namespace in `Earful.Core` (stores) | 0.x |
| Webhook (Standard Webhooks) | Event publisher | [`@earful-dev/webhook`](../packages/webhook) | `Earful.Webhook` | Experimental |
| AMQP 1.0 (RabbitMQ 4, Azure Service Bus, Artemis, Amazon MQ) | Event publisher | [`@earful-dev/amqp`](../packages/amqp) | `Earful.Amqp` | Experimental |
| Amazon SQS and SNS | Event publisher | [`@earful-dev/aws`](../packages/aws) | `Earful.Aws` | Experimental |

## Community

None yet. Yours could be the first.

| Adapter | Kind | Language | Package | Repository | Maintainer | Earful versions |
|---|---|---|---|---|---|---|

## Wanted

Event publishers people have asked for that the maintainers will not build here: a good first
community adapter each. Follow the [publisher rules](adapters.md#an-event-publisher-experimental),
use the event id as the broker's idempotency key, and say so in an issue so two people do not
build the same one.

| Target | Notes |
|---|---|
| Apache Kafka | `kafkajs` or `@confluentinc/kafka-javascript`; `Confluent.Kafka` in .NET. Key by report id so one report's events stay in order; an idempotent producer with `acks=all`. |
| NATS JetStream | `nats` / `NATS.Net`; publish with the event id as `Nats-Msg-Id` for JetStream's deduplication, and wait for the publish acknowledgement. |
| Redis Streams | `XADD` with the event as a field; deduplicate by id on the consumer side (streams have no built-in deduplication). |
| Google Cloud Pub/Sub | `@google-cloud/pubsub` / `Google.Cloud.PubSub.V1`; the event id and type as attributes, an ordering key of the report id if order matters. |

## Listing your adapter

Open a pull request that adds one row to the Community table, in alphabetical order. It is accepted
when the adapter:

1. Has public source under an [OSI-approved licence](https://opensource.org/licenses).
2. Is published to npm or NuGet under a name that is not in the `@earful-dev/` scope or the `Earful.`
   prefix (those are reserved for this repository; `earful-<technology>` or your own scope is
   good).
3. Follows the [adapter guidelines](adapters.md#guidelines), and for a store, runs the shared
   conformance suite in its own CI.
4. Has a README with an install line and a usage example, and says which Earful versions it
   supports.
5. Has someone answering its issues.

Rows whose repository is archived, or which have not worked with a current Earful release for six
months, are moved to a "No longer maintained" list (or removed) after an issue on their repository
goes unanswered for 30 days.
