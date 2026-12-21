# @earful-dev/sqlite

SQLite storage for Earful: reports, an experimental event outbox, and optionally small files in
your own SQLite database. Zero native dependencies: pass Node's built-in `DatabaseSync` from
`node:sqlite`, a `better-sqlite3` database, or anything implementing `SqliteDatabase`.

```sh
npm install @earful-dev/core @earful-dev/sqlite
```

```ts
import { DatabaseSync } from "node:sqlite";
import { createFeedbackHandler } from "@earful-dev/core";
import { SqliteFeedbackStore, SqliteFileStore } from "@earful-dev/sqlite";
import { DiscordNotifier } from "@earful-dev/discord";

const db = new DatabaseSync("feedback.db");
const store = new SqliteFeedbackStore(db, { filesTable: "feedback_files" });
const files = new SqliteFileStore(db);
await store.ensureSchema();
await files.ensureSchema();

export const POST = createFeedbackHandler({
  store,
  files,
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL })],
});
```

Reports live in `feedback_reports` (or a custom table name) with UTC ISO-8601 timestamps and
JSON-encoded file metadata. Files ride in `feedback_files` as `BLOB` rows when you pair
`SqliteFileStore` with `SqliteFeedbackStore` and pass `filesTable`, so `anonymizeReporter`
deletes a reporter's files inside the same `BEGIN IMMEDIATE` transaction that clears their
reports and scrubs waiting outbox events.

Call `ensureSchema()` once per connection to enable foreign keys, WAL mode, a busy timeout, and
create the tables, or copy `schemaSql()` into your own migrations.

The feedback store is also an event outbox (experimental): reports, status changes, and delivery
claims run inside `BEGIN IMMEDIATE` transactions so concurrent relays on a WAL database never
deliver the same event twice within its lease.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/sqlite/CHANGELOG.md).
