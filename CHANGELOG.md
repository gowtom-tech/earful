# Changelog

Each package keeps its own changelog (`packages/*/CHANGELOG.md`, `dotnet/CHANGELOG.md`), written by
Release Please from conventional commits; their entries for 0.1.0 to 0.2.1 were generated the same
way when they began. This file records repository-wide milestones, by hand.

## 0.2.1 (2026-11-09)

- `Earful.SkiaSharp` re-encodes PNGs compressed (zlib level 6, all filters). 0.2.0 wrote raw pixels:
  an 11 KB screenshot became 8.3 MB.

## 0.2.0 (2026-11-09)

Vendored into ChooseLocal and Algomancer; not yet published to npm or NuGet. The `0.1.1-cl.N` and
`0.1.1-algo.N` packages those apps used before it were prerelease snapshots, not releases.

- Report events (experimental): CloudEvents written through a transactional outbox (MongoDB
  embedded in the report, PostgreSQL `feedback_outbox`) and relayed with leases, backoff and
  dead-lettering to a signed webhook (Standard Webhooks), AMQP 1.0 (RabbitMQ 4, Azure Service Bus,
  ActiveMQ Artemis) and AWS SQS/SNS publishers, in both languages. See docs/events.md.
- The widget says that leaving the page ends a recording, and asks before leaving mid-recording.
- A modal form, per-category placeholders, and `fromPostgresJs` for a shared postgres.js pool.
- A failed submit leaves none of its files behind, including when the client disconnects.
- Attachment hardening, in both servers and byte-identical: every file is cut to its format's end,
  stripped of EXIF/GPS and other metadata, and refused when damaged or declaring huge dimensions
  (contract `Sanitizing`, golden files in `contract/sanitize`). Experimental sanitizer and scanner
  hooks with re-encoders (`@earful/sharp`, `Earful.SkiaSharp`) and ClamAV scanners
  (`@earful/clamav`, `Earful.ClamAV`); fail-closed scanning; `dangerously*` overrides that log an
  error at startup. Breaking: see docs/upgrading.md.

## 0.1.0 (2026-11-07)

First version, vendored into ChooseLocal and Algomancer.

- Renamed the project to Earful before any publish: npm `@earful/*`, NuGet `Earful.*`, the
  `<earful-feedback>` element, `earful:open` / `earful:sent` events, `--earful-*` CSS properties and
  `EARFUL_*` environment variables.
- Contract v1: multipart or JSON report, 202 `{id}`, problem details keyed by field.
- TypeScript: core, widget, React wrapper; PostgreSQL, MongoDB, S3, Azure Blob stores; Discord,
  Slack and email notifiers.
- .NET: core, ASP.NET Core endpoint; MongoDB, PostgreSQL, Azure Blob stores; Discord notifier.
