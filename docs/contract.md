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

Anything else is refused with `415`. A JSON body must be exactly one object, or it is refused as
malformed (`400`, `request.malformed`); a field whose value is not a string (a number, a list) counts as
missing, never as its JSON text.

| Field          | Required | Rule                                                                                                                                                                                                               |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `message`      | yes      | Control characters are removed (see below), then trimmed. Not empty, at most `maxMessageLength` (2000) UTF-16 code units after that. |
| `category`     | no       | Trimmed and lower-cased. One of the configured categories (default `bug`, `idea`, `other`). Anything else, or nothing, becomes the last configured category (`other`). Never an error.                             |
| `contactEmail` | no       | Trimmed; empty means none. At most `maxEmailLength` (320) characters and matches the address rule below. Stored, and **never** passed to a notifier.                                                               |
| `page`         | no       | The path the visitor was on. The query string and fragment are dropped. Kept only if it starts with `/` and not `//` and holds none of the page's refused characters (below), then cut to `maxPageLength` (200), one code unit shorter when the cut would split a surrogate pair. Anything else is silently stored as null. Never an error. |
| `files`        | no       | Up to `maxFiles` (3). See "Files".                                                                                                                                                                                 |
| `website`      | no       | The honeypot: the widget renders it where no person sees or fills it. Not empty means a bot: the answer is the usual 202 with a made-up id, and nothing is stored, notified or published. Counted as outcome `spam`. Checked before anything else. |
| `challengeToken` | no     | A human-check token (e.g. Cloudflare Turnstile). Only read when the host configures a verifier; then it is required, and a missing or refused one is a 400 with `errors.challenge` (`challenge.failed`). Never stored. |

Visitor text is cleaned by the same rules in every implementation, never by a language's own idea
of whitespace or control characters (JavaScript, .NET and Java disagree on several):

- **Trimmed** means removing, from both ends, the characters U+0009 to U+000D, U+0020, U+0085,
  U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF. It applies
  to `message`, `category`, `contactEmail`, `page`, `website` and `challengeToken`.
- **Control characters removed from the message:** U+0000 to U+0008, U+000B, U+000C, U+000E to
  U+001F and U+007F to U+009F. Tab, line feed and carriage return stay. A message of nothing but
  these is empty.
- **The page's refused characters:** U+0000 to U+001F, U+007F to U+009F, U+200E, U+200F, U+2028 to
  U+202E and U+2066 to U+2069. A browser's path never holds them; a page with one is stored as null.

Address rule (every implementation uses exactly this regular expression, so they agree on every
input). The excluded ranges are control characters, every space above and the invisible format
characters:

```
^[^\u0000-\u0020\u007F-\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\uFEFF@<>(),;:"\[\]\\]+@[^\u0000-\u0020\u007F-\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\uFEFF@<>(),;:"\[\]\\]+\.[^\u0000-\u0020\u007F-\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\uFEFF@<>(),;:"\[\]\\]+$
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
`maxTotalFileBytes` (9.5 MiB) in all, which keeps a report under Discord's 10 MiB per message. The
byte limits apply to the files as uploaded. A server may refuse videos altogether
(`file.videoNotAllowed`). **One refused file refuses the whole report**, so a report never arrives
with only some of its pictures.

Each file is checked in this order, and the first failure is its error: empty (`file.empty`), kind
(`file.unsupported`), videos allowed (`file.videoNotAllowed`), size (`file.imageTooLarge`,
`file.videoTooLarge`), one video (`file.tooManyVideos`), then the structure (below:
`file.malformed`, `file.noVideo`, `file.metadataTrack`, `file.dimensionsTooLarge`, `file.tooManyFrames`,
`file.animationTooLarge`, in that order of precedence).

## Sanitizing

Every accepted file is **structurally sanitized** before it is stored or sent anywhere: parsed just
far enough to cut what follows its end, drop metadata and read its declared dimensions, without
decoding any pixels. What is stored and sent is the sanitized file (its `size` is the sanitized
size). The output is deterministic, and every implementation produces the same bytes: the golden
files in [`contract/sanitize`](../contract/sanitize) (`cases.json`, `cases/*.input`,
`cases/*.output`) are the reference, built from a corpus crafted in code
(`packages/test-support/src/corpus.ts`). A file that cannot be walked as described is
`file.malformed`.

| Kind | Walk and cut | Kept | Dropped or neutralised |
|---|---|---|---|
| PNG | Chunks from offset 8 (length must be at most 2^31-1, type four ASCII letters, chunk within the file); the first is `IHDR` of length 13 with non-zero size; cut after `IEND`, which is always written empty (`00000000 IEND AE426082`). At least one `IDAT`. An unknown critical chunk is malformed, and so is an `fcTL` frame that is empty or does not fit the canvas. | `IHDR PLTE IDAT IEND`, and `tRNS cHRM gAMA iCCP sBIT sRGB cICP mDCV cLLI bKGD pHYs acTL fcTL fdAT` only at their exact length: `cHRM` 32, `gAMA` 4, `sRGB` 1, `cICP` 4, `mDCV` 24, `cLLI` 8, `pHYs` 9, `acTL` 8, `fcTL` 26; `sBIT` 1/3/3/2/4 and `bKGD` 2/6/1/2/6 by colour type 0/2/3/4/6; `tRNS` 2 (type 0), 6 (type 2), 1-256 (type 3), never for 4 or 6; `iCCP` a 1-79 byte name, NUL, method 0 and data; `fdAT` at least 4 | Every other ancillary chunk (`tEXt zTXt iTXt eXIf tIME` and private ones), and kept kinds of the wrong length. Frames: the number of `fcTL`, at least 1. |
| JPEG | Segments from offset 2; `FF` fill bytes are skipped; `RSTn`/`TEM` are standalone; after `SOS` the entropy data runs to the first `FF` not followed by `00` or `D0-D7`; cut after `EOI`. Exactly one `SOFn` (non-zero size) before the first `SOS`; between 1 and 100 `SOS`. Any other marker is malformed. | `APP0` starting `JFIF\0` of length at least 16, rewritten as `FF E0 00 10`, its first 12 payload bytes and `00 00` (no thumbnail); `APP2` starting `ICC_PROFILE\0`; `APP14` starting `Adobe` of length exactly 14; `SOFn`, `DHT DAC DQT DNL DRI DHP EXP`, scans | Other `APP0` (JFXX thumbnails), `APP1` (EXIF, XMP), other `APP2`, `APP3-APP13`, `APP15`, `COM`, fill bytes. If the first EXIF `APP1` holds IFD0 Orientation (SHORT, count 1) of 2 to 8, a 36-byte big-endian EXIF `APP1` with only that tag is written after SOI and after a leading `APP0`. |
| GIF | Header, logical screen and global colour table, then blocks: `2C` image (descriptor, local table, LZW size, sub-blocks), `21` extension (sub-blocks), `3B` trailer; cut after it. At least one image; every image must fit the logical screen (left + width, top + height). | Images, graphic control (`F9`), application extensions `NETSCAPE2.0` and `ANIMEXTS1.0` | Comments (`FE`), plain text (`01`), other extensions (XMP). Frames: images. |
| WebP | Cut to `8 + RIFF size` (at least 4, within the file). Chunks of fourcc, little-endian size, data, pad byte (a missing final pad byte is tolerated and written back). The first chunk is `VP8 ` (key frame, start code `9D 01 2A`, non-zero size), `VP8L` (signature `2F`) or `VP8X` (at least 10 bytes). | Simple: the first chunk only. Extended: `VP8X ICCP ANIM ANMF ALPH VP8  VP8L`; at least one picture or frame; every `ANMF` frame must fit the canvas (2 x offset + size). | Everything else (`EXIF`, `XMP `, unknown). VP8X flags `0x08` (EXIF) and `0x04` (XMP) cleared; RIFF size rewritten. Sizes: the canvas, each `ANMF` frame and each picture; frames: `ANMF` count, at least 1. |
| MP4 | Top-level boxes from offset 0 while their type is one of `ftyp moov mdat free skip wide moof mfra styp sidx ssix prft pdin emsg uuid meta udta` (size 1 means a 64-bit size, 0 means to the end); cut before the first box that is not, or before fewer than 8 trailing bytes. A known box that runs past the end is malformed. The first box is `ftyp`; a `moov` is required; `ftyp` and `styp` hold at most 64 bytes of payload (brands). Containers (`moov trak mdia minf dinf stbl edts mvex moof traf mfra`) nest at most 16 levels below the top (moov's children are level 1); deeper is malformed. A track's handler is the `hdlr` directly under `mdia` (QuickTime's second `hdlr`, under `minf`, is not). Every `vide` track needs a non-zero `tkhd` width and height and sample entries whose width and height (at offset 24 of a VisualSampleEntry) are non-zero; without any `vide` track the file is `file.noVideo`. Every `vide` sample entry, and every visual sample entry (`avc1 hvc1 av01 vp09 mp4v`...) of a track with another handler (a decoder takes the codec from the entry), is `avc1` or `avc3` holding an `avcC`, or `hvc1` or `hev1` holding an `hvcC` (among the child boxes after the entry's 78 bytes of fields); `avc1` and `hvc1` need at least one SPS there; all of a track's checked entries use the same codec and NAL length size. `avcC`: NAL length size from byte 4 (`& 3`, plus 1), SPS count from byte 5 (`& 0x1f`), then each as a 16-bit length and the NAL unit. `hvcC`: length size from byte 21, the number of arrays at byte 22, then each array's NAL type (`& 0x3f`; 33 is SPS), a 16-bit count and each unit behind its 16-bit length. Everything must fit the box. Every kept sample of a track with checked entries is NAL units behind big-endian lengths of that size, none past the sample's end; an SPS among them (H.264 type 7, HEVC type 33) is read like those in the entry. An SPS that cannot be read (ITU-T H.264 7.3.2.1.1, H.265 7.3.2.2.1) is malformed. `stsd`, `stsc`, `stco`, `co64` and listed `stsz`/`stz2` entries must fit their box (`stz2` fields are 4, 8 or 16 bits), and the samples (`stsz`/`stz2` counts and `trun` sample counts) and chunks (`stco`/`co64` counts) of all tracks together may not exceed `maxVideoSamples` (1 000 000), checked as each table is read. Every track's samples must be locatable: a chunk's run starts at its offset and is as long as its samples' sizes together (from `stsz`/`stz2` and `stsc`); the tables must agree (every declared sample in a chunk) and no track may declare more sample bytes than the kept `mdat`s hold; every run of a track that is not metadata must lie inside a kept `mdat`. In a fragment, each `traf`'s `tfhd` names a declared track (a non-zero `track_ID` from `tkhd`) and gives the base (`base_data_offset`, else the `moof`'s start) and the default sample size (else the track's `trex`); each `trun` starts at the base plus its `data_offset`, or after the previous `trun`'s samples, and every sample (sizes from the `trun`, else the default) must lie inside the `mdat` right after the `moof`. | All other boxes, byte for byte | `udta meta uuid XMP_ ©xyz wide emsg pdin sidx prft` anywhere in the top level or the containers are renamed `free` and their content zeroed, size unchanged; so is any child of `moov trak mdia minf stbl mvex moof traf` that is not a known box (`mvhd tkhd tref edts elst mdhd hdlr vmhd smhd nmhd sthd hmhd dinf dref stsd stts ctts cslg stss stps sdtp sbgp sgpd stsz stz2 stsc stco co64 subs saiz saio mehd trex leva mfhd tfhd tfdt trun senc iods`, the containers and the boxes above); existing `free`/`skip` content is zeroed; so is a top-level `mdat` into which no `stco`/`co64` chunk offset points, unless it follows a `moof`. Every byte of a kept `mdat` that no sample covers is zeroed. Timed-metadata and text tracks (handler `meta camm text sbtl subt`, or a `gpmd camm mebx mett metx urim tx3g wvtt stpp c608 c708` sample entry) have their samples zeroed too, unless allowed, when they are kept; that is done only when every metadata run lies inside a kept `mdat` and none overlaps a kept sample, and never when a fragmented file (one with a `moof`) has any metadata samples; otherwise the file is `file.metadataTrack`. Sizes: every non-zero `tkhd` size, the width and height of every visual sample entry (`avc1 hvc1 av01 vp09 mp4v`... on any track) and every `vide` entry, and the size every SPS declares (H.264: whole macroblocks; HEVC: `pic_width_in_luma_samples` and `pic_height_in_luma_samples`). |
| WebM | EBML header (known size) holding only `EBMLVersion EBMLReadVersion EBMLMaxIDLength EBMLMaxSizeLength DocType DocTypeVersion DocTypeReadVersion Void CRC-32`, each at most once (Void and CRC-32 aside), with `DocType` exactly `webm` (trailing zero bytes ignored); then a `Segment`. A known-size Segment is cut at its end and must hold only Segment children (`SeekHead Info Tracks Cluster Cues Attachments Chapters Tags Void CRC-32`). An unknown-size Segment ends at the first element that is not one; an unknown-size `Cluster` ends at the first element that is not a Cluster child. Children of known-size `EBML`, `SeekHead` (and its `Seek`), `Info`, `Tracks` (and its `TrackEntry` and `Video`), `Cluster` and `BlockGroup` elements must fit them. A `SeekHead` holds only `Seek`, `Void` and `CRC-32`; a `Seek` only `SeekID` (at most 4 bytes), `SeekPosition` (at most 8 bytes), `Void` and `CRC-32`. One `Tracks`. Every `TrackEntry` has a `TrackNumber` from 1 to 2^32 - 1 used by no other, and no `ContentEncodings`; a video track (`TrackType` 1 or a `Video` element) has `CodecID` `V_VP8` or `V_VP9` and non-zero `PixelWidth` and `PixelHeight`, unsigned integers of at most 8 bytes; any other track has `CodecID` `A_OPUS` or `A_VORBIS`. Without a video track, the file is `file.noVideo`. Every `SimpleBlock`, and every `Block` in a `BlockGroup`, comes after `Tracks` and names a declared track (track number, 2-byte timecode, flags); a video block is not laced (flags bits 1-2 zero) and its frame must be readable: a VP8 keyframe header (RFC 6386 9.1), or each VP9 frame of a superframe (Annex B) up to its size (bitstream 6.2). `EncryptedBlock` is refused. `MuxingApp` and `WritingApp` are at most 64 bytes. | All other elements, byte for byte | `Tags`, `Attachments`, `Chapters` and `Cues` are replaced by a `Void` element of the same total length (8-byte size when it fits, zeroed content), and so is every child a player does not need: in `Info` all but `TimestampScale Duration MuxingApp WritingApp Title DateUTC`; in `Tracks` all but `TrackEntry`; in a `TrackEntry` all but `TrackNumber TrackUID TrackType FlagEnabled FlagDefault FlagForced FlagHearingImpaired FlagVisualImpaired FlagTextDescriptions FlagOriginal FlagCommentary FlagLacing MinCache MaxCache DefaultDuration DefaultDecodedFieldDuration MaxBlockAdditionID Language LanguageBCP47 CodecID CodecPrivate CodecDelay SeekPreRoll Video Audio` (so `Name` and `CodecName` go); in `Video` all but `FlagInterlaced FieldOrder StereoMode AlphaMode PixelWidth PixelHeight PixelCrop* DisplayWidth DisplayHeight DisplayUnit AspectRatioType UncompressedFourCC GammaValue FrameRate Colour Projection`; in `Audio` all but `SamplingFrequency OutputSamplingFrequency Channels BitDepth Emphasis`; in a `BlockGroup` all but `Block BlockDuration ReferencePriority ReferenceBlock DiscardPadding` (so `BlockAdditions` go). CRC-32 elements are kept. The content of every `Void` at Segment level and in the EBML header, SeekHead, Seek, Clusters, BlockGroups, Tracks, TrackEntries, Video, Audio and Info, and of `Info` `Title` and `DateUTC`, is zeroed, length kept. Sizes: each video track's `PixelWidth` and `PixelHeight`, and the size every VP8 keyframe and VP9 frame declares (keyframes, intra-only frames, and inter frames that state a size). |

Then the limits: any declared size wider or taller than `maxDimension` (10 000) or with more than
`maxPixels` (40 000 000) pixels is `file.dimensionsTooLarge`; more than `maxFrames` (1000) frames is
`file.tooManyFrames`; an animation (more than one frame) whose frames x canvas width x canvas height
exceeds `maxAnimationPixels` (200 000 000) is `file.animationTooLarge`.

A server may, by its owner's explicit choice, keep the uploaded bytes or skip the limits; see
[attachment security](attachment-security.md).

Files are stored under server-chosen names, `{reportId}/{n}.{ext}` with `n` counting from 1, in
private storage. The visitor's file names are never used anywhere.

## Responses

| Status                       | When                                        | Body                                                                     |
| ---------------------------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| `202 Accepted`               | stored                                      | `{ "id": "<uuid>" }`                                                     |
| `400 Bad Request`            | validation failed, or a body that cannot be read | problem details, see below (`errors.request` for an unreadable body) |
| `413 Content Too Large`      | the body is over `maxRequestBytes` (10 MiB) | problem details, `errors.request`                                        |
| `415 Unsupported Media Type` | neither multipart nor JSON                  | problem details, `errors.request`                                        |
| `429 Too Many Requests`      | over the rate limit                         | problem details, `errors.request`, and a `Retry-After` header in seconds |

Every response carries `X-Content-Type-Options: nosniff`.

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
`files[i]` (about the file at zero-based position `i` among the `files` parts), `challenge` (a
missing or refused human-check token), `request` (a 400 for a body that cannot be read, and every
413, 415 and 429). All text errors and all file errors are reported together. `files` "too large in total" is
only reported when no single file was refused.

The default English messages are in [`contract/messages.json`](../contract/messages.json).
Placeholders are filled from the limits in force; megabyte figures are `bytes / 1048576` rounded to
one decimal, with a trailing `.0` dropped (`3`, `9.5`), and megapixel figures (`maxMegapixels`,
`maxAnimationMegapixels`) are `pixels / 1000000` the same way. Halves round up. An unknown placeholder is left as it is.

`Retry-After` on a 429 is whole seconds until the limit lets one more request through: with a token
bucket, `max(1, ceil((1 - tokens) / refillPerSecond))`, or `3600` when it never refills.

## What happens on 202

The order is part of the contract, because it is what makes the system trustworthy:

1. Every field and file is validated, and every file structurally sanitized. Nothing is kept unless
   all of it is valid.
2. Any configured sanitizers (for example re-encoders) and the scanner run. A file that fails them is
   **withheld**: not stored and not sent, while the report is still accepted, and the notification
   says so ("1 file withheld (failed scan)").
3. The files are stored. **If storing them fails, the report is still accepted**: it is stored
   without them, and the notification carries the files and says they could not be stored. Any of
   its files the store did keep are deleted (by their fixed keys), so none outlive the record.
4. The report is stored. If this fails the server answers `500`, its stored files are deleted, and
   no notification is sent: nobody is told about a report that was not kept.
5. Notifications are dispatched **after** the report is stored, off the request where the platform
   allows it. A failing, slow or missing notifier never changes the response.

Notifications never contain the reply email, only whether one was given. Visitor text never goes
where a chat service acts on mentions (for Discord: the embed, never `content`); any `@everyone`
ping is fixed text chosen by the host.

## Notifications

A notification is built once per accepted report and handed to every notifier. Its text is part of
the contract (the suite reads it from the contract host), so chats look the same whichever server
sent them.

- **Title:** `{appName} feedback: {category}`, or `Feedback: {category}` when no app name is
  configured.
- **Message:** the stored message, unchanged.
- **Fields**, in this order, each shown as a label and a value:

  | Label            | Value                                                                       | Shown        |
  | ---------------- | --------------------------------------------------------------------------- | ------------ |
  | `Page`           | the stored page, or `-` when there is none                                  | always       |
  | `Reporter`       | the label the host gives for its signed-in user                             | when given   |
  | `Reply possible` | `yes, email stored` or `no email given`                                     | always       |
  | `Ref`            | the short ref (below)                                                       | always       |
  | `Attachments`    | the files note (below)                                                      | when not empty |

- **Plain text** (`text` in the contract host, and what a text-only notifier sends): the title, a
  blank line, the message, a blank line, then one `Label: value` line per field, joined by `\n`,
  with no trailing newline.
- **Files:** the files that passed every check, sanitizers and scanner (not the withheld ones),
  named `{n}.{ext}` in upload order (`1.png`, `2.webm`), never by the visitor's names. They are sent
  even when storing them failed: the notification is then their only copy.
- **Files note:** up to two parts, joined by `; `:
  1. if storing the files failed, `{n} could not be stored; shown here only` (`n` the number of
     files sent); otherwise, if there are files, what they are: `1 picture`, `{n} pictures`,
     `1 video`, `{n} videos`, pictures first, joined by `, ` (`2 pictures, 1 video`);
  2. if files were withheld, `{files} withheld (failed scan)` and then
     `{files} withheld (could not be sanitized)`, each only when its count is not zero, joined by
     `; `, where `{files}` is `1 file` or `{n} files`.

  With neither part the note is empty (null in the contract host) and the `Attachments` field is
  not shown.

The reply email is never part of a notification, in any field or file.

## Identifiers and times

- A report `id` is a random (version 4) UUID, written in lower case with dashes.
- The **short ref** is the first 8 hex digits of the id (`3f2b8c1d` for
  `3f2b8c1d-5e6a-...`). Notifications, logs and events show it; people quote it.
- Wherever a person types a ref (the triage API's `/reports/{ref}` routes, and so the CLI), a ref or any id
  prefix is accepted with or without dashes and in any case: it is trimmed, its dashes removed and
  lower-cased; it must then be 1 to 32 hex digits, and dashes are put back after the 8th, 12th, 16th
  and 20th digit to match it against the dashed ids (`3F2B8C1D4E` → `3f2b8c1d-4e`). A prefix that
  matches more than one report finds none (404), as does anything that is not hex.
- Times are written as ISO 8601 in UTC with milliseconds and `Z`
  (`2026-11-07T10:00:00.123Z`).
- Lists of reports are newest first by `createdAt`; the order of reports with the same time is not
  specified.

## Events

The CloudEvents a server may publish are specified in [events](events.md), with JSON Schemas and
golden files in [`contract/events`](../contract/events). An implementation must write the golden
files **byte for byte** from [`golden/input.json`](../contract/events/golden/input.json):

| Golden file                          | Built from                                                         |
| ------------------------------------ | ------------------------------------------------------------------ |
| `report.created.json`                | `report`, `source`                                                 |
| `report.created.contact-email.json`  | the same, with the publisher's opt-in to include `contactEmail`    |
| `report.created.traced.json`         | the same as `report.created.json`, plus `traceContext`             |
| `report.status_changed.json`         | `statusChange` (for `report.id`), `source`                         |
| `report.status_changed.details.json` | the same, plus `statusChangeDetails` (actor, reason, links)        |
| `report.status_changed.traced.json`  | the same as `report.status_changed.json`, plus `traceContext`      |

The serialization rules the golden files fix:

- No whitespace between tokens, and no trailing newline.
- Envelope members in this order: `specversion`, `id`, `source`, `type`, `subject`, `time`,
  `datacontenttype`, `dataschema`, then `traceparent` and `tracestate` when present, then `data`.
- `report.created` data in this order: `reportId`, `shortRef`, `category`, `message`, `page`,
  `reporterId`, `replyPossible`, `createdAt`, `files` (each `key`, `contentType`, `size`), then
  `contactEmail` only when included. `page` and `reporterId` are written as `null` when absent.
- `report.status_changed` data in this order: `reportId`, `shortRef`, `previousStatus`, `status`,
  `resolution` (`null` when none), `changedAt`, then `actor`, `reason` and `links` (each `rel`,
  `href`), each left out, not `null`, when absent.
- Strings escape only what JSON requires: `"` and `\`, and the control characters U+0000 to
  U+001F, as `\b \t \n \f \r` where those exist and as `\u00xx` (lower-case hex) otherwise.
  Everything else is written as UTF-8 as it is, including `<`, `>`, `&`, `'`, U+007F, U+2028 and
  characters outside the BMP.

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
| `POST /feedback-infected`         | a scanner that reports every file infected                    |
| `POST /feedback-challenged`       | a human-check verifier that accepts only the token `pass`     |
| `/triage/...`                     | the [triage API](triage.md) over the same store and files, with the one token `contract-token` |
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

Without `--base-url`, `pnpm contract` runs it against the Node contract host
(`contract/hosts/node`).
