# @earful-dev/mongodb

MongoDB and Azure Cosmos DB (MongoDB API) storage for Earful reports. Implements the triage
extras: list by status, find by short reference, set status, anonymise on account deletion.

```sh
npm install @earful-dev/core @earful-dev/mongodb mongodb
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { MongoFeedbackStore } from "@earful-dev/mongodb";
import { DiscordNotifier } from "@earful-dev/discord";
import { MongoClient } from "mongodb";

const client = new MongoClient(process.env.MONGO_URL!);
const db = client.db("feedback");

export const POST = createFeedbackHandler({
  store: new MongoFeedbackStore(db),
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL })],
});
```

Reports are stored as documents in a collection (default `feedback_reports`). Call
`ensureIndexes()` at startup; without it everything still works, listing and event claims
just scan. Works on Azure Cosmos DB's MongoDB API: no transactions needed, simple indexes only.

The store is also an event outbox (experimental): deliveries are embedded in each report's
document, so the report and its events are written together or not at all. This avoids
multi-document transactions, which Cosmos DB does not support at wire version 8.

Notifiers never see the reply address, only whether one was left.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/mongodb/CHANGELOG.md).
