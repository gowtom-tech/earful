# Earful for .NET

The server side of Earful for ASP.NET Core: one endpoint that takes the widget's reports
(contract v1, [docs/contract.md](../docs/contract.md)), keeps them in **your** database, keeps any
screenshots or recordings in **your** private storage, and pings **your** Discord. It passes the same
contract suite as the TypeScript server, and writes the same database schema, so both can share one
database.

| Package | What it is |
|---|---|
| `Earful.Core` | Validation, byte sniffing, the ordering (files, then report, then notifications), the notification queue, the rate limiter. No ASP.NET Core dependency. |
| `Earful.AspNetCore` | `app.MapEarful("/api/feedback")`, annotated for OpenAPI. |
| `Earful.MongoDB` | Report store for MongoDB and Azure Cosmos DB for MongoDB. |
| `Earful.PostgreSql` | Report store for PostgreSQL (Npgsql). |
| `Earful.Sqlite` | Report store, event outbox, and optional `BLOB` file store for SQLite (`Microsoft.Data.Sqlite`). |
| `Earful.AzureBlob` | File store in a private Azure Blob container. |
| `Earful.S3` | File store in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2). |
| `Earful.Discord` | Discord webhook notifier. |
| `Earful.Slack` | Slack incoming-webhook notifier (no files: the message says how many were not shown). |
| `Earful.Email` | Email notifier: bring your own transport (SMTP, SES, Resend...), files attached, never the reply email. |
| `Earful.SkiaSharp` | Experimental. Re-encodes picture attachments with SkiaSharp (`AddSkiaReencoder()`). |
| `Earful.ClamAV` | Experimental. Scans attachments with ClamAV's clamd (`UseClamAvScanner(o => o.Host = "clamav")`). |
| `Earful.Webhook` | Experimental. Report events as signed webhooks (Standard Webhooks). See [events](../docs/events.md). |
| `Earful.Amqp` | Experimental. Report events as durable AMQP 1.0 messages (RabbitMQ 4, Azure Service Bus, Artemis, Amazon MQ). |
| `Earful.Aws` | Experimental. Report events to Amazon SQS (standard or FIFO) or SNS. |

The version is in `Directory.Build.props`; changes are in [CHANGELOG.md](CHANGELOG.md). Not published
to NuGet yet.

## Quick start (minimal API, Cosmos DB/MongoDB + Azure Blob + Discord)

```csharp
using Azure.Storage.Blobs;
using Earful.AspNetCore;
using MongoDB.Driver;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddEarful(o => o.AppName = "Acme")
    .AddMongoFeedbackStore(_ => new MongoClient(builder.Configuration["Mongo:ConnectionString"]).GetDatabase("acme"))
    .AddAzureBlobFileStore(_ => new BlobContainerClient(builder.Configuration["Storage:ConnectionString"], "feedback-files"))
    .AddDiscordNotifier(o =>
    {
        o.WebhookUrl = builder.Configuration["Feedback:DiscordWebhookUrl"]; // a secret: Key Vault, user-secrets, env
        o.MentionEveryone = true;
    });

var app = builder.Build();
app.MapEarful("/api/feedback");
app.Run();
```

PostgreSQL instead of MongoDB:

```csharp
var dataSource = NpgsqlDataSource.Create(builder.Configuration.GetConnectionString("Default")!);
builder.Services.AddEarful().AddPostgresFeedbackStore(_ => dataSource);
// once at startup, or put PostgresFeedbackStore.SchemaSql in your own migrations:
await new PostgresFeedbackStore(dataSource).EnsureSchemaAsync();
```

Or SQLite (single-file zero-infra store, optionally with BLOB attachments):

```csharp
const string cs = "Data Source=feedback.db";
builder.Services.AddEarful()
    .AddSqliteFeedbackStore(cs)
    .AddSqliteFileStore(cs);
await new SqliteFeedbackStore(cs).EnsureSchemaAsync();
await new SqliteFileStore(cs).EnsureSchemaAsync();
```

### What you can set

- `AddEarful(o => ...)`: `AppName`, `Limits` (e.g. `FeedbackLimits.Default with { MaxFiles = 1 }`),
  `Messages` (replace or translate any message by key, see `MessageKeys`), `NotifyTimeout`,
  `Queue.Capacity` / `Queue.FileBudgetBytes`, and the built-in rate limit (`RateLimitCapacity`,
  `RateLimitRefillPerSecond`, `RateLimitEnabled`; default 10 a minute for the whole endpoint).
- `MapEarful(path, e => ...)`: `ClientKey` (per-user or per-IP buckets: use only values your
  own infrastructure sets; `RateLimitKeys.ForIp(context.Connection.RemoteIpAddress)` gives one
  bucket per IPv4 address or IPv6 /64), `Identify` (the reporter's id and display name from your session; never
  read from the body), `StoreUserAgent` (off by default), `EndpointName`, `DisableRateLimit`.
- `AddDiscordNotifier(o => ...)`: `WebhookUrl`, `MentionEveryone`, `Username`, `Colors`, `Emoji`,
  `Timeout` (default 30 s per post), `FallbackTimeout` (default 10 s, on its own clock, for the
  text-only post after a failed upload). Its HttpClient logs nothing: the webhook URL is the
  credential. Do not put a retrying resilience handler on it (an upload retried is a duplicate post):
  with `ConfigureHttpClientDefaults(... AddStandardResilienceHandler())`, call
  `services.AddHttpClient("DiscordNotifier").RemoveAllResilienceHandlers()`. Keep `NotifyTimeout`
  above `Timeout` so an upload fails by its own timeout first.
- `AddEarful(o => o.Attachments...)`: `AllowVideo` (default true), `ScanTimeout` (default 30 s), and
  the dangerous overrides `DangerouslyKeepOriginalFiles`, `DangerouslySkipDimensionLimits`,
  `DangerouslyFailOpenOnScanError` and `DangerouslyAllowMetadataTracks`, each logged as an error at
  startup. Every attachment is
  structurally sanitized by default (EXIF/GPS removed, trailing data cut, header bombs refused); see
  [docs/attachment-security.md](../docs/attachment-security.md). The limits `MaxDimension` (10 000),
  `MaxPixels` (40 MP), `MaxFrames` (1000), `MaxAnimationPixels` (200 MP, frames x canvas) and `MaxVideoSamples`
  (1 000 000) are on `FeedbackLimits`.
- Attachment plug-ins are experimental (`EARFUL001`; add `<NoWarn>$(NoWarn);EARFUL001</NoWarn>` to opt
  in): `AddFileSanitizer` (e.g. `AddSkiaReencoder()`), `UseFileScanner` (e.g. `UseClamAvScanner()`).
  Serve stored files with `AttachmentHeaders.For(storedFile)`.
- The builder: `AddStore`, `AddFileStore`, `AddNotifier` for your own adapters; `UseDispatcher`
  (`InlineDispatcher.Instance` to deliver before answering), `UseRateLimiter` (e.g. Redis-backed),
  `AddTurnstile` or `UseChallengeVerifier` for a human check ([spam](../docs/spam.md)).
- `app.MapEarfulTriage("/api/feedback/triage", o => o.Tokens.Add(token))`: the token-protected API
  that people and agents use to list reports and record decisions ([triage](../docs/triage.md)).
- Spans and counters come from the `Earful` activity source and meter
  ([telemetry](../docs/telemetry.md)); report events from the outbox ([events](../docs/events.md)).

Notes for hosts:

- **CORS**: the endpoint is plain `POST`; if the widget is served from another origin, add a CORS policy.
- **OpenAPI**: the endpoint has a name, summary, description, tags and every response type. It
  declares no `Accepts` metadata on purpose: routing would then answer other content types with a
  bare 415 itself, while the contract wants problem details. The request body is described in the
  operation's description.
- **Body size**: the endpoint enforces `MaxRequestBytes` (10 MiB) itself and lifts the server's own
  limit for this route only.
- **Account deletion**: `ITriageStore.AnonymizeReporterAsync(userId)` keeps the reports but removes
  the reporter id, reply email, user agent and file list; delete the returned file keys with
  `IFileStore.DeleteAsync`.

## Tests

From this directory:

```sh
dotnet build Earful.slnx
dotnet test                       # unit tests (Earful.Tests)
./tests/run-contract.sh           # builds the contract host, runs contract/suite against it (needs Node 22.12+)
```

Adapter tests against real services are a separate project, deliberately left out of the solution
so a plain `dotnet test` never needs Docker. They fail, never skip, when a service is missing. The
services are the same ones the TypeScript adapter tests use, from the repository root's
`docker-compose.test.yml` (ClamAV is ready after about a minute):

```sh
docker compose -f ../docker-compose.test.yml up -d --wait
../scripts/start-brokers.sh       # waits until RabbitMQ, Artemis, the Service Bus emulator and LocalStack answer
dotnet test --project tests/Earful.IntegrationTests
```

The endpoints default to the ports in that file; override them with the `EARFUL_*` variables the
tests read (for example `EARFUL_POSTGRES` and `EARFUL_MONGO`, as connection strings).
