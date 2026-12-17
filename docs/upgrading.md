# Upgrading

One section per release that needs you to change something, newest first. The changelogs
(`packages/*/CHANGELOG.md`, `dotnet/CHANGELOG.md`) list every change; this page only covers what you
have to do, with before-and-after code. The policy that decides what can change, and when, is in
[docs/versioning.md](versioning.md).

Adding a section is part of any pull request that makes a breaking change or removes a deprecated
API (see the pull request checklist).

## Unreleased: attachments are sanitized by default

Every attachment is now structurally sanitized: trailing data is cut, EXIF/GPS and other metadata
are removed, and the declared dimensions are checked before anything decodes the file
([attachment security](attachment-security.md)). What changes for you:

- **Stored and forwarded files are no longer the uploaded bytes.** A stored file's `size` is the
  sanitized size. If you relied on EXIF (for example the capture date of a phone photo), it is gone;
  only a JPEG's orientation is kept.
- **New 400 errors** for files that were accepted before: `file.malformed` (damaged or incomplete),
  `file.dimensionsTooLarge` (over 10 000 pixels on a side or 40 megapixels), `file.tooManyFrames`
  (over 1000 frames), `file.animationTooLarge` (frames x canvas over 200 megapixels), `file.noVideo` (an MP4 or
  WebM with no video track, such as an audio recording), `file.metadataTrack` (a video whose GPS or
  sensor track cannot be zeroed safely; normally it is zeroed and the video kept), and
  `file.videoNotAllowed` when you set `allowVideo: false`. Videos must also declare their size (MP4 `tkhd` and sample entry, WebM
  `PixelWidth`/`PixelHeight`), animation frames must fit their canvas, and a JPEG may have at most 100
  scans. If you translate messages, add these keys. The widget shows them like any other file error.
- **Tests that post fake files** (a PNG signature padded with zeros) are now refused as malformed.
  Use `sampleFile(kind, size)` from `@earful-dev/core/testing` or `SampleFiles.Create(kind, size)`, which
  now build structurally valid files (at least 316 bytes for MP4 and 51 for WebM; the default size
  is 64 or that minimum).
- **.NET:** `FeedbackValidator.Validate` and `ValidateFiles` take an optional `AttachmentOptions`;
  recompile code that calls them. The new hooks (`IFileSanitizer`, `IFileScanner`,
  `AddFileSanitizer`, `UseFileScanner`) are experimental: add `<NoWarn>$(NoWarn);EARFUL001</NoWarn>`
  to use them.

To keep the old behaviour (not recommended; it logs an error at every startup):

```ts
createFeedbackHandler({ store, attachments: { dangerouslyKeepOriginalFiles: true } });
```

```csharp
builder.Services.AddEarful(o => o.Attachments.DangerouslyKeepOriginalFiles = true);
```

Damaged files and header bombs are still refused with that setting; add
`dangerouslySkipDimensionLimits` only if you have a reason to accept bombs.

## Unreleased: report events

### PostgreSQL: a column and a table for report events

The PostgreSQL store (`@earful-dev/postgres`, `Earful.PostgreSql`) needs one new column on the reports
table and a new outbox table before you turn report events on. Without events, nothing changes:
`setStatus` and `anonymizeReporter` work on a table that has neither. `ensureSchema()` /
`EnsureSchemaAsync()` adds both, idempotently, so a host that calls it at startup has nothing to do.
With your own migrations, add this (shown for the default table names; `schemaSql()` prints it for
yours):

```sql
ALTER TABLE feedback_reports ADD COLUMN IF NOT EXISTS status_change_count integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS feedback_outbox (
  event_id text NOT NULL,
  publisher text NOT NULL,
  report_id uuid NOT NULL REFERENCES feedback_reports (id) ON DELETE CASCADE,
  type text NOT NULL,
  payload text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  locked_until timestamptz NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
  lease text,
  created_at timestamptz NOT NULL,
  delivered_at timestamptz,
  dead_at timestamptz,
  last_error text,
  PRIMARY KEY (event_id, publisher)
);
CREATE INDEX IF NOT EXISTS feedback_outbox_due_idx ON feedback_outbox (publisher, next_attempt_at) WHERE state = 'pending';
```

The outbox table is named `feedback_outbox` next to the default `feedback_reports`, and
`<table>_outbox` next to any other table; set `outboxTable` (TypeScript) or `OutboxTableName` (.NET)
to choose. Deleting a report deletes its events.

## From the working name (feedback-relay) to Earful 0.1

Only relevant if you used a build from before the rename. The npm scope is `@earful-dev/*`, the NuGet
packages are `Earful.*`, the element is `<earful-feedback>`, the events are `earful:open` and
`earful:sent`, CSS custom properties start with `--earful-` and environment variables with
`EARFUL_`.
