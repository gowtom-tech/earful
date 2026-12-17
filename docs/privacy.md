# Privacy and security defaults

Earful is built so that a host can describe, in one paragraph of its privacy notice, exactly
where a visitor's report goes. This page is that paragraph's source.

## What is stored, and where

All of it in **your** infrastructure, through the stores you configure.

| Data | Where | Notes |
|---|---|---|
| Category, message | report store | Message trimmed, at most 2000 characters. |
| Reply email | report store only | Optional, typed by the visitor, never filled in from an account. **Never given to any notifier.** |
| Page | report store, notifications | Path only: query string and fragment are dropped (they often hold tokens and search terms). |
| Screenshots, recordings | file store (private), notifications | Optional. Server-chosen names; the visitor's file names are discarded. **EXIF, GPS and other metadata are removed** before storing (see below). |
| Reporter id | report store | Only if the host's `identify` supplies one, from its own session. Used to honour account deletion. |
| Reporter label | notifications only | Only if the host supplies one (e.g. a username). Not stored. |
| User agent | report store | **Off** unless the host sets `storeUserAgent`. |
| IP address | nowhere | The library never stores it. A host's `clientKey` may use it for rate limiting, in memory. It reaches a human-check verifier (Turnstile's `remoteip`) only when the host sets `remoteIp` (TypeScript), `RemoteIp` (.NET) or `FeedbackServlet.Builder.remoteIp` (Java). |
| Triage state | report store | `status`, `resolvedAt`, `resolution`: written by your team, not the visitor. |

## What leaves your infrastructure

Only what your notifiers send, and only after the report is stored:

- **Discord / Slack / email**: title, category, message, page, short ref, "reply possible" yes/no,
  the reporter label if you supply one, and (Discord and email) the attached files, sanitized as
  described below. Discord and Slack
  are US companies; list them in your privacy notice as your team's notification channel.
- **A virus scanner**, if you configure one: `@earful-dev/clamav` / `Earful.ClamAV` send each file to the
  `clamd` you run, normally in your own infrastructure.
- **Event publishers** (experimental, only if you add one, [events.md](events.md)): the report's
  id, short ref, category, message, page, reporter id, "reply possible", time and the file keys
  (never the files). The reply email only for a publisher you set `includeContactEmail` on, for
  example a support desk that answers people. List each target in your privacy notice.
- Nothing else. The widget talks only to the endpoint you give it.

## Defaults that protect you

- **Private files.** The Azure Blob store creates its container with no public access. The S3 store
  writes objects with no ACL and server-side encryption, and both set `Content-Disposition:
  attachment`, so a file opened from storage downloads instead of rendering. Never make the bucket or
  container public: screenshots show whatever was on the visitor's screen.
- **Bytes decide file types.** SVG, HTML and PDF are refused, so a "picture" can never carry script.
- **No location in pictures or videos.** Phone photos carry EXIF with the GPS position, the camera
  and sometimes the owner's name; phone videos carry their location. Earful strips all of it before a
  file is stored or reaches a notifier (only a JPEG's orientation is kept), and cuts off anything
  hidden after a file's end. Videos whose GPS sits in a timed-metadata track (GoPro, iPhone,
  some Android phones) have those samples zeroed, and are refused when that cannot be done safely.
  Without a re-encoder, data hidden inside what a picture or video legitimately carries (colour
  profiles, extra image data, video samples) is not removed; see attachment security. The time a video was recorded stays in its headers. Details, and the one
  setting that turns this off (`dangerouslyKeepOriginalFiles`), are in
  [attachment security](attachment-security.md).
- **No mention injection.** Visitor text goes only into the Discord embed and Slack text is escaped.
- **Bounded.** 10 MiB per request, 3 files, a rate limit by default, a capped notification queue that
  drops files (not reports) under memory pressure.
- **No credentials from the client.** The reporter's identity comes from the host's session, never
  from a form field.

## Retention and deletion

Earful keeps reports until you delete them. Recommended:

- Know one edge case: when storing a report fails, Earful deletes the files it had already stored,
  so none outlive a report that was not kept. If the report store fails *after* it actually saved
  the report (a lost reply, a timeout after the write), that report is kept but its files are gone,
  and its file list points at nothing. Earful cannot tell the two apart; a store that answers
  reliably avoids it.

- Decide a retention period (for example 12 months) and delete older rows and files on a schedule.
- On account deletion, call `anonymizeReporter(userId)` on the store, then `files.delete(fileKeys)`
  with the keys it returns. Reports are kept (they are about your product), stripped of the reporter
  id, reply email, user agent and files. Events still waiting in the outbox are stripped the same way;
  events already delivered are in the target's hands, so delete them there too.
  With both stores in PostgreSQL, give `PostgresFeedbackStore` the `filesTable` option instead: the
  files are deleted in the same statement as the anonymisation, so a failure leaves nothing half
  done and a retry starts clean.
- Reports from visitors who were not signed in carry no reporter id; if one asks for deletion, find
  their report by its short ref or by the reply email in your database.

## Optional client diagnostics (`@earful-dev/widget/diagnostics`)

Client-side error capture is **off by default** and is not part of the default widget bundle. If a
host app explicitly opts in via `createDiagnosticsCollector()` from `@earful-dev/widget/diagnostics`,
the collector keeps an in-memory ring buffer (default 10 entries, 200 chars each) of recent
uncaught errors, unhandled promise rejections, `console.error` calls, and failed `fetch` calls
(HTTP method, pathname only, and status — never request/response bodies or headers). Before
appending diagnostics to a submitted report, `scrubDiagnosticText` strips URL query strings and
fragments, redacts `Bearer`/`Basic` tokens, and redacts email addresses. Opt-in OpenTelemetry
`traceparent` and `sessionId` values are attached only when the host explicitly supplies getters.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
