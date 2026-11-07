# feedback-relay for .NET

The server side of feedback-relay for ASP.NET Core: one endpoint that takes the widget's reports
(contract v1, [docs/contract.md](../docs/contract.md)), keeps them in **your** database, keeps any
screenshots or recordings in **your** private storage, and pings **your** Discord. It passes the same
contract suite as the TypeScript server, and writes the same database schema, so both can share one
database.

| Package | What it is |
|---|---|
| `FeedbackRelay.Core` | Validation, byte sniffing, the ordering (files, then report, then notifications), the notification queue, the rate limiter. No ASP.NET Core dependency. |
| `FeedbackRelay.AspNetCore` | `app.MapFeedbackRelay("/api/feedback")`, annotated for OpenAPI. |
| `FeedbackRelay.MongoDB` | Report store for MongoDB and Azure Cosmos DB for MongoDB. |
| `FeedbackRelay.PostgreSql` | Report store for PostgreSQL (Npgsql). |
| `FeedbackRelay.AzureBlob` | File store in a private Azure Blob container. |
| `FeedbackRelay.Discord` | Discord webhook notifier. |

Version 0.1.0, not published yet.

## Quick start (minimal API, Cosmos DB/MongoDB + Azure Blob + Discord)

```csharp
using Azure.Storage.Blobs;
using FeedbackRelay.AspNetCore;
using MongoDB.Driver;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddFeedbackRelay(o => o.AppName = "Acme")
    .AddMongoFeedbackStore(_ => new MongoClient(builder.Configuration["Mongo:ConnectionString"]).GetDatabase("acme"))
    .AddAzureBlobFileStore(_ => new BlobContainerClient(builder.Configuration["Storage:ConnectionString"], "feedback-files"))
    .AddDiscordNotifier(o =>
    {
        o.WebhookUrl = builder.Configuration["Feedback:DiscordWebhookUrl"]; // a secret: Key Vault, user-secrets, env
        o.MentionEveryone = true;
    });

var app = builder.Build();
app.MapFeedbackRelay("/api/feedback");
app.Run();
```

PostgreSQL instead of MongoDB:

```csharp
var dataSource = NpgsqlDataSource.Create(builder.Configuration.GetConnectionString("Default")!);
builder.Services.AddFeedbackRelay().AddPostgresFeedbackStore(_ => dataSource);
// once at startup, or put PostgresFeedbackStore.SchemaSql in your own migrations:
await new PostgresFeedbackStore(dataSource).EnsureSchemaAsync();
```

### What you can set

- `AddFeedbackRelay(o => ...)`: `AppName`, `Limits` (e.g. `FeedbackLimits.Default with { MaxFiles = 1 }`),
  `Messages` (replace or translate any message by key, see `MessageKeys`), `NotifyTimeout`,
  `Queue.Capacity` / `Queue.FileBudgetBytes`, and the built-in rate limit (`RateLimitCapacity`,
  `RateLimitRefillPerSecond`, `RateLimitEnabled`; default 10 a minute for the whole endpoint).
- `MapFeedbackRelay(path, e => ...)`: `ClientKey` (per-user or per-IP buckets: use only values your
  own infrastructure sets), `Identify` (the reporter's id and display name from your session; never
  read from the body), `StoreUserAgent` (off by default), `EndpointName`, `DisableRateLimit`.
- The builder: `AddStore`, `AddFileStore`, `AddNotifier` for your own adapters; `UseDispatcher`
  (`InlineDispatcher.Instance` to deliver before answering), `UseRateLimiter` (e.g. Redis-backed).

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
dotnet build FeedbackRelay.slnx
dotnet test                       # unit tests (FeedbackRelay.Tests)
./tests/run-contract.sh           # builds the contract host, runs contract/suite against it (needs Node 20+)
```

Adapter tests against real services are a separate project, deliberately left out of the solution
so a plain `dotnet test` never needs Docker. They fail, never skip, when a service is missing:

```sh
docker run -d --name fr-postgres -e POSTGRES_PASSWORD=feedback -e POSTGRES_DB=feedback -p 54329:5432 postgres:17-alpine
docker run -d --name fr-mongo -p 27217:27017 mongo:8
docker run -d --name fr-azurite -p 10200:10000 mcr.microsoft.com/azure-storage/azurite azurite-blob --blobHost 0.0.0.0 --skipApiVersionCheck --loose
dotnet test --project tests/FeedbackRelay.IntegrationTests
```

Override the endpoints with `FEEDBACK_RELAY_POSTGRES`, `FEEDBACK_RELAY_MONGO` and
`FEEDBACK_RELAY_AZURE_BLOB` (connection strings).
