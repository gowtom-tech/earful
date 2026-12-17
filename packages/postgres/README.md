# @earful-dev/postgres

PostgreSQL storage for Earful: reports and optionally small files in your own database. Works
with `pg`, `postgres.js`, or anything with a `pg`-style `query()`.

```sh
npm install @earful-dev/core @earful-dev/postgres pg
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { PostgresFeedbackStore, PostgresFileStore } from "@earful-dev/postgres";
import { DiscordNotifier } from "@earful-dev/discord";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const POST = createFeedbackHandler({
  store: new PostgresFeedbackStore(pool),
  files: new PostgresFileStore(pool),
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL })],
});
```

Reports live in `feedback_reports` (or a custom table name). Files ride in `feedback_files` when
you use `PostgresFileStore` alongside `PostgresFeedbackStore` with `filesTable` pointing to it,
so `anonymizeReporter` deletes a reporter's files in the same statement. Use
`ensureSchema()` once (or put `schemaSql()` output in your migrations).

For `postgres.js` users, wrap the client with `fromPostgresJs(sql)` to share the pool instead
of opening a second one with `pg`.

The feedback store is also an event outbox (experimental): each delivery is a row written by
the same SQL statement as the report or status change, using `FOR UPDATE SKIP LOCKED` so
concurrent relays never wait on each other.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/postgres/CHANGELOG.md).
