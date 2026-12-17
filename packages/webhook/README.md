# @earful-dev/webhook

**Experimental.** Sends Earful report events to a URL as signed webhooks, so a report can become a
task for an agent, a support desk, n8n, Zapier or your own endpoint. Each event is a CloudEvent
(structured JSON, `application/cloudevents+json`) signed per
[Standard Webhooks](https://www.standardwebhooks.com/): `webhook-id` (the event id),
`webhook-timestamp` and `webhook-signature` (HMAC-SHA256). Any 2xx counts as delivered; anything
else, a redirect or a timeout is retried by the relay with backoff. See [docs/events.md](https://github.com/gowtom-tech/earful/blob/main/docs/events.md).

```sh
npm install @earful-dev/core @earful-dev/webhook
```

```ts
import { createFeedbackHandler, startEventRelay, withEvents } from "@earful-dev/core";
import { WebhookPublisher } from "@earful-dev/webhook";

const publishers = [new WebhookPublisher({ url: process.env.TASKS_WEBHOOK_URL!, secret: process.env.TASKS_WEBHOOK_SECRET!, name: "tasks" })];
const store = withEvents(new MongoFeedbackStore(db), { source: "https://shop.example", publishers });
export const POST = createFeedbackHandler({ store /* ... */ });
startEventRelay({ store, publishers });
```

Receiving, with the raw body (verify before you parse):

```ts
import { verifyWebhook } from "@earful-dev/webhook";

const event = await verifyWebhook(process.env.TASKS_WEBHOOK_SECRET!, request.headers, await request.text());
// Delivery is at least once: skip event.id if you have seen it.
```

The reply email is never sent unless you set `includeContactEmail: true` on the publisher.
Requires Node 20.3+ (or any runtime with Web Crypto and `AbortSignal.any`). No dependencies
beyond `@earful-dev/core`.

See [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/webhook/CHANGELOG.md).
