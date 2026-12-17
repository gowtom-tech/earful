# @earful-dev/core

Validation, file sniffing, ordering and the HTTP handler for Earful servers. Framework-free; runs
on Node, Next.js route handlers, Bun and Deno. Provides `createFeedbackHandler` for the report
endpoint, `createTriageHandler` for admin access, the rate limiter, the notification queue, the
event outbox, and the relay for report events.

```sh
npm install @earful-dev/core
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { DiscordNotifier } from "@earful-dev/discord";
import { PostgresFeedbackStore, PostgresFileStore } from "@earful-dev/postgres";

export const POST = createFeedbackHandler({
  appName: "Acme",
  store: new PostgresFeedbackStore(pool),
  files: new PostgresFileStore(pool),
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL })],
});
```

The handler validates submissions against configurable limits, sniffs file types from their bytes,
stores files before reports (never the reverse), and sends notifications only after the database
row is written. By default a `NotificationQueue` delivers notifications in the background;
`scheduledDispatcher` hands them to a serverless `after()`, and `inlineDispatcher` delivers them
before answering. The rate limiter defaults
to 10 requests per minute for the whole endpoint.

The event outbox (experimental) writes report events inside the same transaction as the report or
status change, so a relay can publish them later with at-least-once delivery. The relay retries
on any non-2xx response, redirect or timeout with backoff.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/core/CHANGELOG.md).
