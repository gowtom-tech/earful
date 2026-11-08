# Changelog

Each package keeps its own changelog (`packages/*/CHANGELOG.md`, `dotnet/CHANGELOG.md`), written by
Release Please from conventional commits. This file records repository-wide milestones.

## Unreleased

- Renamed the project to Earful before any publish: npm `@earful/*`, NuGet `Earful.*`, the
  `<earful-feedback>` element, `earful:open` / `earful:sent` events, `--earful-*` CSS properties and
  `EARFUL_*` environment variables.
- Contract v1: multipart or JSON report, 202 `{id}`, problem details keyed by field.
- TypeScript: core, widget, React wrapper; PostgreSQL, MongoDB, S3, Azure Blob stores; Discord,
  Slack and email notifiers.
- .NET: core, ASP.NET Core endpoint; MongoDB, PostgreSQL, Azure Blob stores; Discord notifier.
- Attachment hardening, in both servers and byte-identical: every file is cut to its format's end,
  stripped of EXIF/GPS and other metadata, and refused when damaged or declaring huge dimensions
  (contract `Sanitizing`, golden files in `contract/sanitize`). Experimental sanitizer and scanner
  hooks with re-encoders (`@earful/sharp`, `Earful.SkiaSharp`) and ClamAV scanners
  (`@earful/clamav`, `Earful.ClamAV`); fail-closed scanning; `dangerously*` overrides that log an
  error at startup. Breaking: see docs/upgrading.md.
