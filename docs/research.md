# Why build this (survey, 2026-11-07)

Before building, we looked for an existing open-source project that does the whole job as a
library: a small widget in your app, reports posted to your own route, kept in your own database,
files in your own private storage, a ping in your own Discord, and a server for .NET as well as
Node. None does.

| Project | Licence | Reports in your DB | Screenshot / recording | Discord | Servers | Why not |
|---|---|---|---|---|---|---|
| [SitePing](https://github.com/NeosiaNexus/SitePing) | MIT | Yes (Prisma/Drizzle, Postgres) | Screenshot only | Yes | Node | Built for clients annotating a site; no recording, MongoDB, Azure or .NET. Closest mature option. |
| [snapfeed](https://github.com/shimoverse/snapfeed) | MIT | Supabase only | Both | Yes | Node | Not on npm, 2 stars; Postgres only through Supabase. Closest in shape. |
| [Sentry user feedback](https://docs.sentry.io/platforms/javascript/user-feedback/) | MIT SDK | No (Sentry) | Screenshot | No | Sentry | Reports live in Sentry; self-tunnelling means parsing Sentry envelopes. |
| [Formbricks](https://github.com/formbricks/formbricks) | AGPL + EE | No (its own) | Upload only | Webhook | Platform | A survey platform you deploy; reports live there. |
| [BugPin](https://github.com/aranticlabs/bugpin) | AGPL server | No (its own SQLite) | Screenshot | No | Platform | Separate platform. |
| [Fider](https://github.com/getfider/fider), [LogChimp](https://github.com/logchimp/logchimp) | AGPL / MIT | No | No | Webhooks | Platform | Feedback boards, not in-app reports. |
| [feedbackfin](https://www.npmjs.com/package/feedbackfin) | Apache-2.0 | Any webhook | No | Fork only | none | Unmaintained since 2022. |
| NuGet | | | | | | Nothing for in-app web feedback. |

What none of them has: a .NET server, MongoDB/Cosmos DB storage, Azure Blob storage, private
recordings, a language-neutral contract with a test suite, and a plain end-user feedback tab.

If you only need Node, PostgreSQL and S3, and no screen recording, SitePing is a reasonable choice.

This research was done under the working name "feedback-relay"; the project is now Earful.
