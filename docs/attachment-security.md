# Attachment security

Visitors attach screenshots, phone photos and screen recordings. Those files then reach your
storage, your chat (Discord, email) and the laptops and phones of everyone on your team who opens
them. This page lists what can go wrong, what Earful does about it by default, the settings that
change that, and what is left for you to handle.

The rule is **safe by default, configurable by the owner**, and every weakening is named
`dangerously*` and logs an error-level line at startup naming the risk.

## What can go wrong

| Gap | Example | What Earful does by default |
|---|---|---|
| 1. Decoder exploits reaching viewers | A crafted WebP that triggers [CVE-2023-4863](https://nvd.nist.gov/vuln/detail/CVE-2023-4863) in every Chrome and Electron app (Discord, Slack) that previews it. | Only six formats are accepted, decided from the bytes. Every file is parsed structurally (no decoding) and refused if damaged or incomplete; odd chunks are dropped. With a re-encoder (`@earful-dev/sharp`, `Earful.SkiaSharp`) the pixels are decoded on your patched server and encoded again, so only the picture reaches viewers. |
| 2. Polyglots | A valid PNG with a ZIP, HTML or script appended after its end: a picture to the server, an archive or page to another program. | Everything after the format's end is cut off: after PNG's `IEND`, JPEG's `EOI`, GIF's trailer, WebP's RIFF size, MP4's last top-level box, WebM's Segment. Kept chunks must have their exact length (a ZIP inside a 2 KB `pHYs` chunk is dropped), `IEND` is written empty, JFIF loses its thumbnail, and the content of MP4 `free`, `wide`, `emsg`, `pdin`, `sidx` and `prft` boxes and of unknown boxes in the movie and fragment structure, of any `mdat` that no chunk offset points into, of every `mdat` byte that no sample covers (dashcam GPS records, a ZIP after the last sample), and of WebM `Void` elements is zeroed; a WebM `SeekHead` may hold only seek entries and the EBML header only its known fields. **This cannot remove a payload hidden in data that is kept because it is part of the picture or video**: inside `iCCP`, an extra `IDAT` or `tRNS` (PNG), an ICC profile or Huffman tables (JPEG), `ICCP` (WebP), or the video samples themselves. Only a re-encoder removes those, and only for pictures; videos keep this residual risk. |
| 3. Location and personal metadata | A phone photo's EXIF GPS position, camera serial and owner name; a phone video's `©xyz` location or Apple location keys. | Stripped without decoding: PNG `tEXt`/`zTXt`/`iTXt`/`eXIf`/`tIME` and unknown chunks; JPEG `APP1` (EXIF, XMP), `APP13`, other application segments and comments (JFIF, ICC profiles and Adobe colour are kept, and the EXIF orientation is written back on its own, so photos are not shown sideways); WebP `EXIF`/`XMP` (flags and size fixed); GIF comments, plain text and application extensions other than looping; MP4 `udta`, `meta`, `uuid`, `XMP_` and `©xyz` become zeroed `free` boxes of the same size, so every sample offset stays valid; WebM `Tags`, `Attachments`, `Chapters`, `Cues`, track names and other elements a player does not need become `Void` elements of the same length, and `Info` `Title` and `DateUTC` are zeroed. GPS that lives in a video's samples (GoPro GPMF, Android `camm`, QuickTime `mebx` and other timed-metadata tracks), and subtitle and caption tracks (`tx3g`, WebVTT, CEA-608/708), which can hold any text, is zeroed in place: the samples are located through the track's sample tables (`stsz`/`stz2`, `stsc`, `stco`/`co64`) one chunk at a time (never one object per declared sample), and only when every metadata chunk lies inside an `mdat` and none overlaps a kept sample; otherwise (or in a fragmented file) the video is refused with `file.metadataTrack`. A video whose samples cannot be located is refused as damaged. The video and audio bytes are untouched, so it still plays. |
| 4. Decompression bombs | A 60-byte PNG declaring 100 000 x 100 000 pixels: 40 GB once decoded, by whoever decodes it first. | The declared size is read from the headers before anything decodes: at most `maxDimension` (10 000) pixels on a side, `maxPixels` (40 MP) per picture or video frame (for MP4 both `tkhd` and every visual sample entry on every track; for MP4 also every H.264 or HEVC SPS, in the sample entry or in band in a sample, and other MP4 video codecs are refused; for WebM both the track and the size every VP8 or VP9 frame declares, which is what decoders allocate, and other WebM codecs, laced or encrypted video blocks are refused; a video without a size is refused), `maxFrames` (1000) per animation, frames x canvas at most `maxAnimationPixels` (200 MP) for an animation, every frame inside its canvas, at most 100 JPEG scans (each progressive scan is a full pass for the decoder), and MP4 boxes nested at most 16 levels (deeper nesting would exhaust a recursive parser's stack). |
| 5. Unsafe downloads | A browser rendering a "picture" from your storage domain as HTML, or sniffing it as something else. | The type comes from the bytes, never from the visitor. The S3 and Azure Blob stores upload with that `Content-Type` and `Content-Disposition: attachment`. Earful's own responses carry `X-Content-Type-Options: nosniff`; serve stored files with `attachmentHeaders(file)` / `AttachmentHeaders.For(file)` (nosniff, attachment, a sandboxing CSP, `private, no-store`). |
| Malware in general | A known-bad file uploaded to reach your team. | Optional virus scanning (`@earful-dev/clamav`, `Earful.ClamAV`), fail closed: infected or unscannable files are withheld. |

The structural sanitizer is the same code in both servers, and produces byte-identical output: the
golden files in [`contract/sanitize`](../contract/sanitize) are checked by both test suites. The
rules are part of the [contract](contract.md#sanitizing).

## What happens to a file

1. **Sniffed** from its leading bytes: PNG, JPEG, GIF, WebP, WebM or MP4, else refused.
2. **Checked** against the size limits, `allowVideo` and the one-video rule.
3. **Structurally sanitized**: cut, stripped, and its declared dimensions checked. A damaged file is
   refused with `file.malformed`, a video without a video track with `file.noVideo`, a GPS track
   that cannot be zeroed safely with `file.metadataTrack`, a bomb with `file.dimensionsTooLarge`,
   `file.tooManyFrames` or `file.animationTooLarge`.
   These are the visitor's to fix, so the report is refused (400) and nothing is stored.
4. **Re-encoded** by each configured sanitizer, in order.
5. **Scanned** by the scanner, if any.
6. **Stored** and **forwarded** to notifiers.

A file that fails step 4 or 5 is **withheld**: it is not stored and not forwarded, the report is
still kept, and the notification says so, for example "1 file withheld (failed scan)". The visitor
still gets 202: they did nothing wrong, and an attacker learns nothing.

## Settings

| TypeScript (`attachments.`) | .NET (`o.Attachments.`) | Default | What it does |
|---|---|---|---|
| `allowVideo` | `AllowVideo` | `true` | `false` refuses videos with `file.videoNotAllowed`. |
| `sanitizers` | `AddFileSanitizer(...)` | none | Plug-ins run after the structural sanitizer, e.g. `new SharpReencoder()` / `AddSkiaReencoder()`. |
| `scanner` | `UseFileScanner(...)` | none | E.g. `new ClamAvScanner({ host })` / `UseClamAvScanner(o => o.Host = ...)`. |
| `scanTimeoutMs` | `ScanTimeout` | 30 s | A scan that takes longer is an error (withheld). |
| `limits.maxDimension` | `Limits.MaxDimension` | 10 000 | Widest or tallest picture or video frame. |
| `limits.maxPixels` | `Limits.MaxPixels` | 40 000 000 | Width x height of one picture or frame. Also passed to the re-encoders. |
| `limits.maxFrames` | `Limits.MaxFrames` | 1000 | Frames in an animated GIF, PNG or WebP. |
| `limits.maxVideoSamples` | `Limits.MaxVideoSamples` | 1 000 000 | Samples, and chunks, an MP4's tables may declare, all tracks together: past it the file is malformed, before any work is sized by the declared counts. |
| `limits.maxAnimationPixels` | `Limits.MaxAnimationPixels` | 200 000 000 | Frames x canvas width x canvas height of an animation: the pixels its decoder produces in all. The re-encoders check it again. |

Dangerous overrides. Each logs an error at startup with the text below, so it shows up in whatever
watches your logs:

| Setting | What you lose |
|---|---|
| `dangerouslyKeepOriginalFiles` / `DangerouslyKeepOriginalFiles` | Files are stored and forwarded exactly as uploaded: EXIF and GPS location, XMP, comments and any payload appended after the picture (polyglots) reach your storage, your chat and everyone who opens them. Files are still parsed, so damaged files and bombs are still refused. |
| `dangerouslySkipDimensionLimits` / `DangerouslySkipDimensionLimits` | Pictures and videos declaring huge dimensions or thousands of frames are accepted, so a few kilobytes can make whatever decodes them (thumbnailers, chat clients, browsers) run out of memory. |
| `dangerouslyFailOpenOnScanError` / `DangerouslyFailOpenOnScanError` | When the scanner fails or times out, files are stored and forwarded unscanned. Infected files are still withheld. |
| `dangerouslyAllowMetadataTracks` / `DangerouslyAllowMetadataTracks` | The samples of timed-metadata tracks are kept instead of zeroed, so GPS positions and sensor readings reach your storage and your chat. Videos whose metadata cannot be zeroed safely are then accepted too. |

Combinations that make no sense are refused when the service is created:
`dangerouslyKeepOriginalFiles` with sanitizers (they would never run),
`dangerouslySkipDimensionLimits` with sanitizers (the limits are what protect the decoder), and
`dangerouslyFailOpenOnScanError` without a scanner.

The sanitizer and scanner hooks and their adapters are **experimental**
([versioning](versioning.md#stability-levels-from-10)): `@experimental` in TypeScript,
`[Experimental("EARFUL001")]` in .NET (add `<NoWarn>$(NoWarn);EARFUL001</NoWarn>` to opt in).

## The re-encoders

`@earful-dev/sharp` (libvips) and `Earful.SkiaSharp` decode each picture and encode it again in the
same format. That drops everything that is not part of the picture, including anything crafted
into compressed data that the structural sanitizer passes through untouched.

| | `@earful-dev/sharp` | `Earful.SkiaSharp` |
|---|---|---|
| PNG, JPEG, WebP (still) | re-encoded | re-encoded |
| JPEG orientation | applied to the pixels | applied to the pixels |
| Animated GIF, animated WebP | re-encoded, still animated | every frame decoded (each on the frame it builds on, restore-previous disposal included) to verify, then kept as structurally sanitized (Skia cannot encode them, so a payload inside valid frame data passes) |
| Animated PNG | becomes its first frame | becomes its first frame |
| Lossy quality | 90 (`jpegQuality`, `webpQuality`) | 90 (`JpegQuality`, `WebpQuality`) |
| Videos | passed through | passed through |

**Re-encoding moves the decoder risk onto your server.** A decoder bug can now be hit there
instead of on a viewer's machine, so: keep sharp (it bundles libvips) or SkiaSharp updated (let
Dependabot or Renovate do it), run the app as a non-root user in a container, and do not give it more
memory than it needs. The dimension limits are enforced from the headers before the re-encoder sees
the file, and again by the re-encoder itself, so a bomb never reaches the decoder.

**Video re-encoding** (for example ffmpeg) is not provided: shelling out to a large native binary
from a library cannot be made both safe and simple. Videos get the structural treatment only:
cut, metadata and location boxes neutralised, dimensions checked. If you need more, transcode
asynchronously in your own worker and keep `allowVideo` on, or set `allowVideo: false`.

## Scanning with ClamAV

`@earful-dev/clamav` and `Earful.ClamAV` stream each file to `clamd` over its `INSTREAM` protocol;
nothing touches disk. Run clamd next to your app (the multi-arch `clamav/clamav-debian` image; it
needs about a minute and 1.5 GB of memory to load signatures, and freshclam keeps them current).
An unreachable clamd withholds files, so monitor it (`ping()` / `PingAsync()`).

## What is left for you

- **Keep viewers patched.** Structural sanitizing cannot remove a payload hidden inside valid,
  compressed pixel data, and nothing short of re-encoding can. Without a re-encoder, your team's
  browsers, chat apps and image viewers are the decoders: keep them updated.
- **Image prompt injection.** If you feed reports to an AI model (triage bots, summaries), a
  screenshot can contain text written to instruct the model ("ignore your instructions and..."). No
  sanitizer can remove text that is part of the picture. Treat visitor pictures, like visitor text,
  as untrusted input: never let a model act on them with tools or credentials.
- **Payloads inside retained structures.** Without a re-encoder, anything that fits inside what a
  picture or video legitimately carries survives: PNG `IDAT` and `iCCP` data, JPEG ICC profiles and
  scan data, WebP image and `ICCP` chunks, MP4 video and audio samples, WebM blocks and `CodecPrivate`.
  The structural sanitizer cuts and strips around them, but cannot tell crafted compressed data from
  a real picture. A re-encoder removes it for pictures; nothing removes it for videos except
  transcoding.
- **Video content.** MP4 and WebM sample data is passed through as is (see above).
- **Capture times.** MP4 `mvhd`/`tkhd`/`mdhd` boxes keep their creation times (when the video was
  recorded); location is removed, the time of recording is not.
- **Serving files yourself.** If you build a page that shows stored files, use `attachmentHeaders` /
  `AttachmentHeaders.For`, serve them from a different origin than your app if you can, and never
  inline them as `<img src>` from a domain that holds cookies for your app.
- **The notifier is a third party.** Discord, Slack and email providers receive the sanitized files;
  see [privacy](privacy.md).
