# Earful

[![node](https://github.com/gowtom-tech/earful/actions/workflows/node.yml/badge.svg?branch=main)](https://github.com/gowtom-tech/earful/actions/workflows/node.yml)
[![dotnet](https://github.com/gowtom-tech/earful/actions/workflows/dotnet.yml/badge.svg?branch=main)](https://github.com/gowtom-tech/earful/actions/workflows/dotnet.yml)
[![java](https://github.com/gowtom-tech/earful/actions/workflows/java.yml/badge.svg?branch=main)](https://github.com/gowtom-tech/earful/actions/workflows/java.yml)
[![npm](https://img.shields.io/npm/v/@earful-dev/core?label=%40earful-dev%2Fcore)](https://www.npmjs.com/package/@earful-dev/core)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/gowtom-tech/earful/badge)](https://scorecard.dev/viewer/?uri=github.com/gowtom-tech/earful)
[![MIT licence](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)

> Give us an earful.

A self-owned feedback button and **agent-native triage pipeline** for your web app.

Visitors click a slim **Feedback** tab on the right edge, pick *Something's broken*, *An idea* or
*Other*, write a message, and can attach a screenshot (paste one, or capture the tab) or record up
to 30 seconds of their screen. The report goes to **your own endpoint**, is stored in **your own
database**, the files in **your own private storage**, your team gets a ping in **your own Discord,
Slack or email**, and your coding agent (Claude Code, Cursor, Codex, or your own) can read reports,
inspect screenshots, fix bugs, and record decisions directly over **MCP** (`earful mcp`) or durable
events.

No third-party SaaS sees your users' reports unless you choose to notify one.

![Earful end-to-end demo: 7 KB feedback widget with opt-in diagnostics, local triage inbox, and Claude Code via earful mcp](docs/assets/earful-demo.gif)

*Try the full loop locally in 10 seconds (`pnpm build && pnpm demo`) — see [examples/node-server](examples/node-server/README.md).*

| | |
|---|---|
| Widget | A framework-free web component, about 7 KB minified and Brotli-compressed (`pnpm size` holds it there). React wrapper included. |
| Servers | TypeScript (Next.js route handlers, Node, Express, Bun, Deno), .NET (ASP.NET Core minimal API) and Java 21 (any Jakarta Servlet 6 container, Spring Boot 4; [java/](java/README.md)). All three pass the same [contract test suite](docs/contract.md). |
| Report stores | PostgreSQL, SQLite, MongoDB / Azure Cosmos DB, in-memory |
| File stores | S3-compatible (AWS, R2, MinIO, B2), Azure Blob, PostgreSQL `bytea`, SQLite `BLOB`, in-memory |
| Notifiers | Discord, Slack (incoming webhook or Bot API with file uploads), email (bring your own sender) |
| MCP & CLI | Zero-dependency `earful mcp` stdio server (`list_reports`, `get_report`, `get_attachment`, `set_status`) with prompt-injection fencing, inline vision screenshots, and OpenTelemetry `_meta.traceparent` propagation ([docs/agents.md](docs/agents.md)) |
| Events (experimental) | Durable report events for task queues and agents: a transactional outbox, at-least-once relay, signed webhooks, AMQP 1.0, SQS and SNS ([docs/events.md](docs/events.md)) |
| Telemetry | OpenTelemetry traces, metrics and W3C trace propagation across submission, outbox relay, and MCP triage ([docs/telemetry.md](docs/telemetry.md)) |

## What it guarantees

- **The database row comes first.** Files are stored, then the report, then notifications go out.
  A dead webhook never loses a report; a report that failed to save is never announced.
- **File types are decided by bytes,** never by the name or the declared type. PNG, JPEG, WebP,
  GIF, WebM and MP4 only. Files get server-chosen names (`{reportId}/1.png`).
- **One bad file refuses the whole report,** so you never get a report missing some of its pictures.
- **The reply email never leaves your database.** Notifiers are not even given it: they only learn
  whether one was left.
- **Visitor text cannot ping your team.** Discord's `@everyone` comes only from fixed text you turn
  on; the visitor's words go in the embed, where Discord ignores mentions.
- **If the chat refuses the files,** the text is posted alone, saying so. If file storage is down,
  the report is kept and the notification carries the files.
- **If the server is too busy for files** (a 429 on a report with attachments), the widget sends the
  words alone and tells the visitor their pictures were not sent.
- **Rate-limited** by default, bounded memory for queued notifications, 10 MiB request cap.

Read [docs/privacy.md](docs/privacy.md) for exactly what is stored and where.

Attachments are made safe before anyone sees them: every file is cut to its format's end
(polyglots), stripped of EXIF, GPS and other metadata, and refused if damaged or if it declares more
pixels than the limits (decompression bombs); GPS tracks in videos are zeroed. Payloads hidden inside data a
picture or video legitimately carries survive structural sanitizing; a re-encoder removes them from pictures. Re-encoding (`@earful-dev/sharp`, `Earful.SkiaSharp`) and
virus scanning (`@earful-dev/clamav`, `Earful.ClamAV`) plug in on top. See
[docs/attachment-security.md](docs/attachment-security.md).

## Quick start (Next.js, PostgreSQL, Discord)

```sh
npm install @earful-dev/core @earful-dev/postgres @earful-dev/discord @earful-dev/react pg
```

`app/api/feedback/route.ts`:

```ts
import { createFeedbackHandler, scheduledDispatcher } from "@earful-dev/core";
import { DiscordNotifier } from "@earful-dev/discord";
import { PostgresFeedbackStore, PostgresFileStore } from "@earful-dev/postgres";
import { after } from "next/server";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const POST = createFeedbackHandler({
  appName: "Acme",
  store: new PostgresFeedbackStore(pool),
  files: new PostgresFileStore(pool), // or S3FileStore / AzureBlobFileStore
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL, mentionEveryone: true })],
  // Serverless: deliver notifications after the response instead of in-process.
  dispatcher: scheduledDispatcher((task) => after(task)),
});
```

Already using postgres.js (Drizzle's `postgres-js` driver, for example)? Share its pool:
`new PostgresFeedbackStore(fromPostgresJs(sql))`, and the same for `PostgresFileStore`.

Create the tables once (or copy `store.schemaSql()` into your migrations):

```ts
await new PostgresFeedbackStore(pool).ensureSchema();
await new PostgresFileStore(pool).ensureSchema();
```

`app/layout.tsx`:

```tsx
import { Earful } from "@earful-dev/react";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <Earful endpoint="/api/feedback" />
      </body>
    </html>
  );
}
```

That is all. Open any page, click **Feedback**, send one, and look in the `feedback_reports` table.

### Without a framework

```html
<earful-feedback endpoint="/api/feedback"></earful-feedback>
<script src="/earful.js"></script> <!-- @earful-dev/widget/earful.js -->
```

```ts
import { createServer } from "node:http";
import { createFeedbackHandler } from "@earful-dev/core";
import { toNodeListener } from "@earful-dev/core/node";

const feedback = toNodeListener(createFeedbackHandler({ store, files, notifiers }));
createServer((req, res) => (req.url === "/api/feedback" ? feedback(req, res) : serveTheRest(req, res)));
```

A runnable end-to-end demo (feedback widget, opt-in diagnostics, triage API, `earful ui`, and `earful mcp`) is in [examples/node-server](examples/node-server/README.md).

To have an agent work your reports (triage them, decide, record why, even open a draft fix), see
[Let an agent work your feedback](docs/agents.md) and the small, tested
[examples/agent](examples/agent/README.md).

### ASP.NET Core

```csharp
builder.Services.AddEarful(o => o.AppName = "Acme")
    .AddMongoFeedbackStore(_ => mongoDatabase)
    .AddAzureBlobFileStore(_ => new BlobContainerClient(storageConnectionString, "feedback-files"))
    .AddDiscordNotifier(o => o.WebhookUrl = builder.Configuration["Feedback:DiscordWebhookUrl"]);

app.MapEarful("/api/feedback");
```

See [dotnet/README.md](dotnet/README.md).

## Triage from your coding agent (`earful mcp`)

Point Claude Code, Cursor, Codex, or any MCP client at your app's [triage API](docs/triage.md) — zero dependencies, prompt-injection fenced, with inline screenshots for vision models and W3C `params._meta.traceparent` forwarding:

```json
{
  "mcpServers": {
    "earful": {
      "command": "npx",
      "args": ["@earful-dev/cli", "mcp"],
      "env": {
        "EARFUL_URL": "https://app.example/api/feedback/triage",
        "EARFUL_TOKEN": "${EARFUL_TOKEN}"
      }
    }
  }
}
```

Then ask your agent: *"Check new user feedback, inspect the screenshot, fix the bug, and mark the report addressed with the PR link."*

Prefer a browser inbox? Run `npx @earful-dev/cli ui` for a zero-dependency local web triage UI on `127.0.0.1:4310` (never exposes `EARFUL_TOKEN` to the browser). Want the agent to also see recent client-side JS errors, failed HTTP statuses, and OpenTelemetry `traceparent`? Plug `@earful-dev/widget/diagnostics` into `<Earful fetcher={collector.wrapFetcher()} />` — see the complete copy-paste [examples/nextjs](examples/nextjs/README.md) quickstart, [Let an agent work your feedback](docs/agents.md), and [examples/agent](examples/agent/README.md).

## Customising the widget

```html
<earful-feedback endpoint="/api/feedback" capture="off" max-recording-seconds="20"
  style="--earful-accent: #7c3aed; --earful-accent-hover: #6d28d9"></earful-feedback>
```

- Text: `element.strings = { ...element.strings, tab: "Retour", heading: "Votre avis" }` (every
  visible word is in `DEFAULT_STRINGS`).
- Categories: `element.categories = [{ value: "question", label: "A question" }, ...]` (and the same
  list in the server's `limits.categories`). Give one a `placeholder` to prompt the message box while
  it is chosen.
- Modal: the `modal` attribute (React: `modal`) centres the form over a backdrop that closes it when
  clicked; the backdrop steps aside with the form while a screenshot or recording is taken.
- Headers such as a CSRF token: `element.requestInit = { headers: { "x-csrf-token": token } }`.
- Your own transport: `element.fetcher = (url, init) => ...` (React: the `fetcher` prop), e.g. to
  send reports with files to another origin. Return a `Response` whose body is unread.
- Open it from your own button: `window.dispatchEvent(new Event("earful:open"))` or
  `openFeedback()`.
- Hear about sent reports: the `earful:sent` event, `detail.id`.
- Hear when the form closes: the `earful:close` event (React: `onClose`).
- Style: CSS custom properties (`--earful-accent`, `--earful-bg`, `--earful-text`, `--earful-font`, `--earful-radius`,
  `--earful-z`, ...), or `::part(tab)`, `::part(panel)` and `::part(backdrop)`. Follows the system
  dark mode.

## Server options worth knowing

| Option | Default | |
|---|---|---|
| `rateLimiter` | 10 a minute, one bucket for the endpoint | Pass `clientKey` for per-user/IP buckets (only trust headers your own proxy sets; `rateLimitKeyForIp(ip)` gives one bucket per IPv4 address or IPv6 /64), a shared limiter for many replicas, or `false`. |
| `identify(request)` | none | Returns `{ reporterId, reporterLabel }` from your session. Stored for account deletion; never read from the body. |
| `storeUserAgent` | `false` | |
| `limits` | contract defaults | `maxFiles: 0` turns attachments off. |
| `messages` | English | Translate any validation message by key. |
| `attachments` | safe | `allowVideo`, `sanitizers`, `scanner`; the `dangerously*` overrides are in [attachment security](docs/attachment-security.md). |
| `dispatcher` | in-process queue | `inlineDispatcher` waits for delivery; `scheduledDispatcher(after)` for serverless. |

Triage: the PostgreSQL, SQLite and MongoDB stores implement `list`, `find(idOrPrefix)`, `setStatus(id, status,
resolution, { actor, reason, links })` and `anonymizeReporter(userId)` for account deletion. The
[triage API](docs/triage.md) and the `earful` command put the same over HTTP, for people and coding
agents ([agents](docs/agents.md)). Statuses are `new`, `in_progress`, `declined`, `addressed` and
`dismissed`.

## Packages

| Package | |
|---|---|
| [`@earful-dev/core`](packages/core) | Validation, sniffing, ordering, the `(Request) => Response` handler, rate limiter, queue, in-memory adapters (`/testing`), Node bridge (`/node`) |
| [`@earful-dev/widget`](packages/widget) | `<earful-feedback>` web component, capture helpers, and opt-in `/diagnostics` subpath |
| [`@earful-dev/react`](packages/react) | `<Earful>` and `openFeedback()` |
| [`@earful-dev/postgres`](packages/postgres) | `PostgresFeedbackStore`, `PostgresFileStore` |
| [`@earful-dev/sqlite`](packages/sqlite) | `SqliteFeedbackStore`, `SqliteFileStore` (zero native deps: `node:sqlite` or `better-sqlite3`) |
| [`@earful-dev/mongodb`](packages/mongodb) | `MongoFeedbackStore` (MongoDB and Cosmos DB) |
| [`@earful-dev/s3`](packages/s3) | `S3FileStore` |
| [`@earful-dev/azure-blob`](packages/azure-blob) | `AzureBlobFileStore` |
| [`@earful-dev/discord`](packages/discord) | `DiscordNotifier` |
| [`@earful-dev/slack`](packages/slack) | `SlackNotifier` (incoming webhook or Bot API with screenshot/video uploads) |
| [`@earful-dev/email`](packages/email) | `EmailNotifier` (bring nodemailer, Resend, SES...) |
| [`@earful-dev/sharp`](packages/sharp) | `SharpReencoder`: re-encodes pictures with libvips (experimental) |
| [`@earful-dev/clamav`](packages/clamav) | `ClamAvScanner`: virus scanning through clamd (experimental) |
| [`@earful-dev/amqp`](packages/amqp) | `AmqpPublisher`: report events as durable AMQP 1.0 messages (RabbitMQ 4, Azure Service Bus, Artemis, Amazon MQ). Experimental |
| [`@earful-dev/aws`](packages/aws) | `SqsPublisher` (`/sqs`) and `SnsPublisher` (`/sns`): report events to SQS, standard or FIFO, or SNS. Experimental |
| [`@earful-dev/cli`](packages/cli) | The `earful` CLI, zero-dependency `earful mcp` stdio server for AI coding agents, and local `earful ui` web triage inbox |
| [`@earful-dev/webhook`](packages/webhook) | `WebhookPublisher`: report events as signed webhooks (Standard Webhooks), `verifyWebhook` for receivers. Experimental |
| [`dotnet/`](dotnet) | `Earful.Core`, `.AspNetCore`, `.MongoDB`, `.PostgreSql`, `.Sqlite`, `.AzureBlob`, `.S3`, `.Discord`, `.Slack`, `.Email`, `.SkiaSharp`, `.ClamAV`, `.Webhook`, `.Amqp`, `.Aws` (the last five experimental) |
| [`java/`](java) | Java 21 / Jakarta Servlet 6 & Spring Boot 4 modules (`dev.earful.*`) |

Adding a store or a notifier is one small interface: see [docs/adapters.md](docs/adapters.md).

## Development

```sh
pnpm install
pnpm test              # unit, widget and the contract suite against the TypeScript server
pnpm typecheck && pnpm lint
docker compose -f docker-compose.test.yml up -d
pnpm test:adapters     # PostgreSQL, MongoDB, S3, Azure Blob and ClamAV against real services
pnpm build && npx playwright test   # the widget in Chromium, real tab capture included
cd dotnet && dotnet test && ./tests/run-contract.sh
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Status

Pre-1.0. TypeScript packages (`@earful-dev/*`) are published to npm with SLSA provenance;
.NET (`Earful.*`) and Java (`dev.earful`) are currently released as GitHub Releases / source
packages (see [CHANGELOG.md](CHANGELOG.md)). The HTTP contract is version 1. Source:
<https://github.com/gowtom-tech/earful>.

What each version promises, how long deprecated APIs are kept, and which Node.js, .NET and browser
versions are supported: [docs/versioning.md](docs/versioning.md). What is planned:
[ROADMAP.md](ROADMAP.md). Who uses it: [ADOPTERS.md](ADOPTERS.md).

## Community

- Questions and ideas: [Discussions](https://github.com/gowtom-tech/earful/discussions). Bugs: [issues](https://github.com/gowtom-tech/earful/issues/new/choose).
- Security problems: privately, as [SECURITY.md](SECURITY.md) describes.
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md); new stores and notifiers: [docs/adapters.md](docs/adapters.md)
  and the [adapter catalogue](docs/community-adapters.md).
- How the project is run: [GOVERNANCE.md](GOVERNANCE.md) and [MAINTAINERS.md](MAINTAINERS.md).
- Everyone follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Licence

[MIT](LICENSE)
