# Roadmap

Where Earful is going, roughly in order. Nothing here is a promise or has a date; it is what the
maintainers intend to work on next, so you can plan around it and tell us what is missing.
Comment on the linked issue or start a discussion to change it (a change of direction is a
"significant change" in [GOVERNANCE.md](GOVERNANCE.md#how-decisions-are-made)).

## Now: first public release

- Land the first two adopters' migrations ([ADOPTERS.md](ADOPTERS.md)) and release what they needed.
- Publish 0.x to npm (`@earful-dev/*`, live with OIDC provenance; bootstrap `@earful-dev/sqlite` before its first automated release) and NuGet (once `NUGET_USER` and NuGet Trusted Publishing are configured) ([docs/oss-practices.md](docs/oss-practices.md)).
- Finish remaining post-public-launch items: OpenSSF Best Practices badge registration and the docs site.

## Next: towards 1.0

- **Formal verification of concurrency & state invariants.** Add [Quint](https://quint-lang.org/) (TLA+) specifications for:
  - the transactional outbox + lease/relay + `anonymizeReporter` protocol (safety: no duplicate delivery within a lease, zero PII delivered after anonymization commits, no lost event on crash/rollback; liveness: every pending event reaches `delivered` or `dead`), and
  - the bounded notification queue (`fileBudgetBytes` accounting, shutdown draining) and token-bucket rate limiter.
- **Scheduled mutation testing in CI.** Add a weekly workflow running StrykerJS (TypeScript), PITest (Java), and Stryker.NET (.NET) to prevent silent assertion decay and close remaining boundary/parser gaps.
- **Cross-language SQLite interop & SQLite E2E coverage.** Add an automated integration test where TypeScript (`@earful-dev/sqlite`), .NET (`Earful.Sqlite`), and Java (`earful-sqlite`) read and update one shared SQLite `.db` file, plus a Playwright Chromium widget → HTTP → SQLite → `earful mcp` / triage API end-to-end test.
- **Coverage-guided differential sanitizer fuzzing.** Complement the seeded mutation fuzzers with coverage-guided fuzzers (`jsfuzz`, `SharpFuzz`, `Jazzer`) asserting byte-for-byte agreement across TypeScript, .NET, and Java parsers.
- **Stability you can see.** Mark every public API Stable, Experimental or Deprecated, and check the
  public API surface in CI so an accidental breaking change fails the build
  ([docs/versioning.md](docs/versioning.md)).
- **Forward compatibility of the contract.** Suite cases proving that servers and the widget tolerate
  fields they do not know, so contract 1 can grow without breaking anyone.
- **More browsers in CI.** The widget is tested in Chromium; add Firefox and WebKit.
- **Runtime floor.** Raise the declared Node.js minimum from 20 (no longer supported upstream) to 22.
- **Agents that work the feedback (experimental).** The [triage API](docs/triage.md) and the
  `earful` command let an agent read reports, record what it decided and why, and let owners
  reopen what it declined. Next: a worked example of an agent that receives report events, opens a
  draft pull request or declines with a reason, and reports back.

## Later: the ecosystem

- Community adapters, listed in the [catalogue](docs/community-adapters.md). Stores and notifiers
  people have asked about are good candidates; open a "New adapter" issue.
- A docs site with one page per adapter, in the shape of the Testcontainers module pages.
- A recipe for [Drasi](https://drasi.io/) continuous queries over the report tables (for example
  "five reports about the same page within an hour"), alongside the outbox rather than instead of it:
  the outbox delivers each report once, a continuous query watches for patterns across them.

## 1.0

*Draft: these criteria are not final yet.*

1.0 is released when the public API has been stable for a few minor releases, at least two
production adopters have upgraded across a minor release without code changes, and the items under
"Next" are done.
