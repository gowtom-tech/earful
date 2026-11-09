# Roadmap

Where Earful is going, roughly in order. Nothing here is a promise or has a date; it is what the
maintainers intend to work on next, so you can plan around it and tell us what is missing.
Comment on the linked issue or start a discussion to change it (a change of direction is a
"significant change" in [GOVERNANCE.md](GOVERNANCE.md#how-decisions-are-made)).

## Now: first public release

- Land the first two adopters' migrations ([ADOPTERS.md](ADOPTERS.md)) and release what they needed.
- Publish 0.x to npm and NuGet, from CI, with provenance ([docs/oss-practices.md](docs/oss-practices.md)).
- Make the repository public and switch on the "when public" items: Discussions, code scanning,
  OpenSSF Scorecard, branch rules, the docs site.

## Next: towards 1.0

- **Stability you can see.** Mark every public API Stable, Experimental or Deprecated, and check the
  public API surface in CI so an accidental breaking change fails the build
  ([docs/versioning.md](docs/versioning.md)).
- **.NET parity.** The TypeScript side has an S3 file store, a PostgreSQL file store, and Slack and
  email notifiers that .NET does not have yet.
- **Forward compatibility of the contract.** Suite cases proving that servers and the widget tolerate
  fields they do not know, so contract 1 can grow without breaking anyone.
- **More browsers in CI.** The widget is tested in Chromium; add Firefox and WebKit.
- **Runtime floor.** Raise the declared Node.js minimum from 20 (no longer supported upstream) to 22.
- **Report events (experimental).** Purge delivered outbox rows: `purgeDelivered(olderThan)` on
  the outbox stores, for a host to run on a schedule. Until then delivered events stay in the outbox,
  and their payloads keep the message, page and reporter id until the reporter is anonymised
  ([docs/events.md](docs/events.md)).

## Later: the ecosystem

- Community adapters, listed in the [catalogue](docs/community-adapters.md). Stores and notifiers
  people have asked about are good candidates; open a "New adapter" issue.
- A docs site with one page per adapter, in the shape of the Testcontainers module pages.

## 1.0

*Draft: these criteria are not final yet.*

1.0 is released when the public API has been stable for a few minor releases, at least two
production adopters have upgraded across a minor release without code changes, and the items under
"Next" are done.
