# @earful-dev/amqp

**Experimental.** Sends Earful report events over AMQP 1.0, so a report becomes a message on a
queue or topic that an agent, a worker or a person takes as a task. Works with RabbitMQ 4 (native
AMQP 1.0), Azure Service Bus, ActiveMQ Artemis and Amazon MQ for ActiveMQ. See
[docs/events.md](https://github.com/gowtom-tech/earful/blob/main/docs/events.md).

```sh
npm install @earful-dev/core @earful-dev/amqp rhea
```

```ts
import { AmqpPublisher } from "@earful-dev/amqp";

// RabbitMQ 4: the queue must exist; address it as /queues/<name> (or /exchanges/<x>/<key>).
const rabbit = new AmqpPublisher({ url: "amqps://user:pass@rabbit.example", address: "/queues/earful-{category}" });

// Azure Service Bus: a CBS token per entity, from the connection string's shared access key.
const bus = new AmqpPublisher({ serviceBusConnectionString: process.env.SERVICEBUS!, address: "earful-reports", name: "servicebus" });
```

Each message is durable and sent settled: the relay counts it delivered only when the broker
accepts it, and retries a rejection, a lost connection or a timeout. `message-id` is the event id
(deduplicate on it), `subject` the event type, the body one data section holding the CloudEvent
(`application/cloudevents+json`), and the application properties `type`, `reportId` and
`category` (when the event has one) are there for routing and filters.

`{category}` in the address becomes the report's category, or `none` for events that have none
(status changes); `{type}` becomes the event type. On Artemis, create the queue as anycast, or
messages to an address with no queue are dropped. Call `close()` on shutdown.

Tested against RabbitMQ 4.2, ActiveMQ Artemis 2.44 and the Azure Service Bus emulator 2.0
(`scripts/start-brokers.sh`). `rhea` 3 is a peer dependency. Microsoft Entra ID sign-in for
Service Bus is not supported yet.

See [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/amqp/CHANGELOG.md).
