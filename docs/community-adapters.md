# Adapter catalogue

Stores and notifiers for Earful, in one place. Modelled on the Testcontainers
[modules catalogue](https://testcontainers.com/modules/), which lists core, official (vendor) and
community modules side by side.

**Maintained here** adapters are released and supported with Earful itself. **Community** adapters
live in their authors' repositories; their authors release and support them. A listing means the
adapter met the criteria below when it was added, not that the Earful maintainers have reviewed its
code: read it before you trust it with your users' reports.

## Maintained here

| Adapter | Kind | TypeScript | .NET | Stability |
|---|---|---|---|---|
| PostgreSQL | Report store, file store | [`@earful/postgres`](../packages/postgres) | `Earful.PostgreSql` (report store) | 0.x |
| MongoDB / Azure Cosmos DB | Report store | [`@earful/mongodb`](../packages/mongodb) | `Earful.MongoDB` | 0.x |
| S3-compatible (AWS, R2, MinIO, B2) | File store | [`@earful/s3`](../packages/s3) | | 0.x |
| Azure Blob | File store | [`@earful/azure-blob`](../packages/azure-blob) | `Earful.AzureBlob` | 0.x |
| Discord | Notifier | [`@earful/discord`](../packages/discord) | `Earful.Discord` | 0.x |
| Slack | Notifier | [`@earful/slack`](../packages/slack) | | 0.x |
| Email (bring your own sender) | Notifier | [`@earful/email`](../packages/email) | | 0.x |
| In-memory (tests) | Report store, file store, notifier | `@earful/core/testing` | `Earful.Testing` namespace in `Earful.Core` (stores) | 0.x |

## Community

None yet. Yours could be the first.

| Adapter | Kind | Language | Package | Repository | Maintainer | Earful versions |
|---|---|---|---|---|---|---|

## Listing your adapter

Open a pull request that adds one row to the Community table, in alphabetical order. It is accepted
when the adapter:

1. Has public source under an [OSI-approved licence](https://opensource.org/licenses).
2. Is published to npm or NuGet under a name that is not in the `@earful/` scope or the `Earful.`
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
