# Earful HTTP contract, version 1

This is the whole interface between the widget and a server. Any server that follows it works with
the widget, and the contract test suite (`contract/suite`) checks a server against it. The
TypeScript and .NET implementations in this repository both pass it.

The contract is versioned on its own. Adding an optional field or a new error key is a minor
change; removing or renaming anything, or changing a status code, is a new major version.

## The request

`POST` to whatever path the host mounts it on (examples use `/api/feedback`).

Two body types are accepted:

| Content-Type          | When                                          | Fields                                                                                          |
| --------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `multipart/form-data` | always allowed; required when there are files | text parts `category`, `message`, `contactEmail`, `page`; zero or more file parts named `files` |
| `application/json`    | reports without files                         | `{ "category": "...", "message": "...", "contactEmail": "...", "page": "..." }`                 |

Anything else is refused with `415`.

| Field          | Required | Rule                                                                                                                                                                                                               |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `message`      | yes      | Trimmed. Not empty, at most `maxMessageLength` (2000) UTF-16 code units after trimming.                                                                                                                            |
| `category`     | no       | Trimmed and lower-cased. One of the configured categories (default `bug`, `idea`, `other`). Anything else, or nothing, becomes the last configured category (`other`). Never an error.                             |
| `contactEmail` | no       | Trimmed; empty means none. At most `maxEmailLength` (320) characters and matches the address rule below. Stored, and **never** passed to a notifier.                                                               |
| `page`         | no       | The path the visitor was on. The query string and fragment are dropped. Kept only if it starts with `/` and not `//`, then cut to `maxPageLength` (200). Anything else is silently stored as null. Never an error. |
| `files`        | no       | Up to `maxFiles` (3). See "Files".                                                                                                                                                                                 |

Address rule (both implementations use exactly this regular expression, so they agree on every
input):

```
^[^\s@<>(),;:"\[\]\\]+@[^\s@<>(),;:"\[\]\\]+\.[^\s@<>(),;:"\[\]\\]+$
```

Fields the server sets, never the client: `id` (a random UUID), `createdAt`, `status` (`new`),
`reporterId` (from the host's own session, if it supplies one), `userAgent` (only if the host turns
it on).

## Files

The type of each file is decided **only from its leading bytes**. The part's declared
`Content-Type` and its file name are ignored and never stored.

| Kind | Recognised by                                                                                                            | Stored as             |
| ---- | ------------------------------------------------------------------------------------------------------------------------ | --------------------- |
| PNG  | `89 50 4E 47 0D 0A 1A 0A`                                                                                                | `image/png`, `.png`   |
| JPEG | `FF D8 FF`                                                                                                               | `image/jpeg`, `.jpg`  |
| GIF  | `GIF87a` or `GIF89a`                                                                                                     | `image/gif`, `.gif`   |
| WebP | `RIFF` at 0 and `WEBP` at 8                                                                                              | `image/webp`, `.webp` |
| WebM | EBML `1A 45 DF A3` at 0 and the ASCII bytes `webm` within the first 64 bytes                                             | `video/webm`, `.webm` |
| MP4  | `ftyp` at offset 4 and a video major brand at 8: `isom iso2 iso4 iso5 iso6 mp41 mp42 avc1 qt   M4V  dash 3gp4 3gp5 MSNV` | `video/mp4`, `.mp4`   |

Everything else (Matroska `.mkv`, HEIC, AVIF, M4A, SVG, PDF, text) is refused.

Limits: pictures up to `maxImageBytes` (3 MiB), one video up to `maxVideoBytes` (8 MiB),
`maxTotalFileBytes` (9.5 MiB) in all, which keeps a report under Discord's 10 MiB per message.
**One refused file refuses the whole report**, so a report never arrives with only some of its
pictures.

Files are stored under server-chosen names, `{reportId}/{n}.{ext}` with `n` counting from 1, in
private storage. The visitor's file names are never used anywhere.

## Responses

| Status                       | When                                        | Body                                                                     |
| ---------------------------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| `202 Accepted`               | stored                                      | `{ "id": "<uuid>" }`                                                     |
| `400 Bad Request`            | validation failed                           | problem details, see below                                               |
| `413 Content Too Large`      | the body is over `maxRequestBytes` (10 MiB) | problem details, `errors.request`                                        |
| `415 Unsupported Media Type` | neither multipart nor JSON                  | problem details, `errors.request`                                        |
| `429 Too Many Requests`      | over the rate limit                         | problem details, `errors.request`, and a `Retry-After` header in seconds |

Error bodies are `application/problem+json`, shaped like ASP.NET Core's validation problem so that
a .NET server produces them without custom code:

```json
{
  "type": "https://tools.ietf.org/html/rfc9110#section-15.5.1",
  "title": "One or more validation errors occurred.",
  "status": 400,
  "errors": {
    "message": ["Please tell us what happened."],
    "files[1]": ["Pictures can be up to 3 MB."]
  }
}
```

Error keys: `message`, `contactEmail`, `files` (about the set: too many, too large in total),
`files[i]` (about the file at zero-based position `i` among the `files` parts), `request` (413, 415,
429). All text errors and all file errors are reported together. `files` "too large in total" is
only reported when no single file was refused.

The default English messages are in [`contract/messages.json`](../contract/messages.json).
Placeholders are filled from the limits in force; megabyte figures are `bytes / 1048576` rounded to
one decimal, with a trailing `.0` dropped (`3`, `9.5`).

## What happens on 202

The order is part of the contract, because it is what makes the system trustworthy:

1. Every field and file is validated. Nothing is kept unless all of it is valid.
2. The files are stored. **If storing them fails, the report is still accepted**: it is stored
   without them, and the notification carries the files and says they could not be stored. Any of
   its files the store did keep are deleted (by their fixed keys), so none outlive the record.
3. The report is stored. If this fails the server answers `500`, its stored files are deleted, and
   no notification is sent: nobody is told about a report that was not kept.
4. Notifications are dispatched **after** the report is stored, off the request where the platform
   allows it. A failing, slow or missing notifier never changes the response.

Notifications never contain the reply email, only whether one was given. Visitor text never goes
where a chat service acts on mentions (for Discord: the embed, never `content`); any `@everyone`
ping is fixed text chosen by the host.

## The contract host (for the test suite)

To check behaviour that is not visible over HTTP, each implementation ships a small test host that
mounts the endpoint several times with in-memory storage, and adds two inspection routes. These
routes exist only in the test host, never in the libraries.

| Path                              | Mounted with                                                  |
| --------------------------------- | ------------------------------------------------------------- |
| `POST /feedback`                  | defaults, a generous rate limit                               |
| `POST /feedback-limited`          | a rate limit of 2 requests, no refill                         |
| `POST /feedback-failing-files`    | a file store that always throws                               |
| `POST /feedback-failing-notifier` | a notifier that always throws                                 |
| `GET /__contract/reports/{id}`    | `{ "report": {...}, "notifications": [...] }`, 404 if unknown |
| `POST /__contract/reset`          | forgets everything, resets rate limits                        |

The report object uses the field names `id`, `category`, `message`, `contactEmail`, `page`,
`status`, `createdAt` (ISO 8601), and `files: [{ "key", "contentType", "size" }]`. Each notification
is `{ "title", "text", "replyPossible", "files": [{ "name", "contentType", "size" }], "filesNote" }`,
where `text` is everything the notifier would show, as one string.

Run the suite against any server:

```sh
node contract/suite/run.mjs --base-url http://localhost:5299
```
