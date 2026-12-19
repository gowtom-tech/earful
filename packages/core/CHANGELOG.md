# Changelog

@earful/core. Written by Release Please from Conventional Commits; the entries up to 0.2.1 were generated the same way when per-package changelogs began.

## [0.2.8](https://github.com/gowtom-tech/earful/compare/core-v0.2.7...core-v0.2.8) (2026-12-19)


### Documentation

* link package changelogs from all npm READMEs ([9d62967](https://github.com/gowtom-tech/earful/commit/9d6296754e6d2d3e3a594aa5971e0e5b3223969a))

## [0.2.7](https://github.com/gowtom-tech/earful/compare/core-v0.2.6...core-v0.2.7) (2026-11-19)


### Features

* **core:** read the picture size VP8, VP9, H.264 and HEVC streams declare ([a9ed63e](https://github.com/gowtom-tech/earful/commit/a9ed63e8f26a2ed460fab71c7098bc06df573ba0))
* rate-limit key helpers giving one bucket per IPv4 address or IPv6 /64 ([24b55db](https://github.com/gowtom-tech/earful/commit/24b55db7384ccae86e016576a3b1b960b3ce56d3))


### Bug Fixes

* **core:** clean visitor text by the contract's own whitespace, control and page rules ([681ce6a](https://github.com/gowtom-tech/earful/commit/681ce6a0202d02718b77efc3203f02292c786cf2))
* **core:** drop payloads hidden in a truecolor PLTE, extra GIF extension blocks and chunks nested in WebP frames ([c1bffd3](https://github.com/gowtom-tech/earful/commit/c1bffd3106cfce9385528e46ae10f706971c3ccd))
* **core:** keep the WebP frame after an odd-sized one aligned ([cd7dbc6](https://github.com/gowtom-tech/earful/commit/cd7dbc63e8ffd7fcfc552566ed5860a8442ae77d))
* **core:** MP4 checks every picture sample entry's codec and SPS, whatever the track's handler ([d93f3db](https://github.com/gowtom-tech/earful/commit/d93f3db5d09a9f98ba8e2a244dfdd3fe38441df5))
* **core:** MP4 video must be H.264 or HEVC with every SPS checked, and unused mdat bytes, text tracks and unknown boxes are zeroed ([1baee86](https://github.com/gowtom-tech/earful/commit/1baee8699beea203b2a1a04290dcb9f38029e6b9))
* **core:** refuse multipart bodies of more than 1024 parts before parsing them ([9602699](https://github.com/gowtom-tech/earful/commit/9602699f47ae1848e701c5d824468978c142919d))
* **core:** WebM must be VP8 or VP9 with every frame's own size checked, and nothing hides in Chapters, SeekHead or the EBML header ([165ced9](https://github.com/gowtom-tech/earful/commit/165ced93f160b19a01197fa2b0f35c26bca94905))
* **core:** WebM voids Cues and elements a player does not need, caps track numbers, and refuses repeated header fields ([05f78df](https://github.com/gowtom-tech/earful/commit/05f78dff6efecef535a86dc67c1a0f30e2ef1154))


### Documentation

* bring the READMEs up to date and drop references to private projects before going public ([99a392e](https://github.com/gowtom-tech/earful/commit/99a392e006992b045d99add6514ad9ba33d55c1f))
* **core:** keep the note on why each event delivery joins the visitor's trace ([6877e65](https://github.com/gowtom-tech/earful/commit/6877e659b3ef97924988d96b2510826aca1a2398))
* **packages:** a README for every published package, with absolute links that work on npm ([25a69ce](https://github.com/gowtom-tech/earful/commit/25a69ce4167d3643709151f828c5c2e525e749ba))

## [0.2.6](https://github.com/gowtom-tech/earful/compare/core-v0.2.5...core-v0.2.6) (2026-11-11)


### Features

* **core:** a honeypot field and an optional human check, with a Cloudflare Turnstile verifier ([1c24e83](https://github.com/gowtom-tech/earful/commit/1c24e838d51ad6e0c8c532f59ff1772a027a4f29))

## [0.2.5](https://github.com/gowtom-tech/earful/compare/core-v0.2.4...core-v0.2.5) (2026-11-11)


### Features

* **telemetry:** count decisions by the status set and the kind of actor ([cc4f54f](https://github.com/gowtom-tech/earful/commit/cc4f54f5f946e90702be2a37cc0a68f4e703536d))

## [0.2.4](https://github.com/gowtom-tech/earful/compare/core-v0.2.3...core-v0.2.4) (2026-11-10)


### Features

* **telemetry:** queued notifications and event deliveries stay in the report's trace ([4c0c2f4](https://github.com/gowtom-tech/earful/commit/4c0c2f475780ccbf7c79aed017a31ce1543d1691))

## [0.2.3](https://github.com/gowtom-tech/earful/compare/core-v0.2.2...core-v0.2.3) (2026-11-10)


### Features

* **core:** events carry the W3C trace context they were written in (CloudEvents distributed tracing) ([ef17c88](https://github.com/gowtom-tech/earful/commit/ef17c88b5c16d7d0c1218d471de948ad241c6379))
* **core:** OpenTelemetry spans and counters from @earful/core, the same names as .NET, through @opentelemetry/api ([a11fcbd](https://github.com/gowtom-tech/earful/commit/a11fcbdd9f3c1d13d572139458d16dfbedebc59b))
* **events:** merge the TypeScript trace context ([3054474](https://github.com/gowtom-tech/earful/commit/3054474c0c90f1e1b091796b0399e2275b70321c))

## [0.2.2](https://github.com/gowtom-tech/earful/compare/core-v0.2.1...core-v0.2.2) (2026-11-10)


### Features

* **cli:** the earful command: list, show, download files and record decisions through the triage API ([083d373](https://github.com/gowtom-tech/earful/commit/083d373359b4818fd8e7aab2ccb7043ec516553c))
* **core:** the triage API, createTriageHandler: list, read, download files and decide on reports with a bearer token ([5c771f8](https://github.com/gowtom-tech/earful/commit/5c771f841a8fdb6b3f7619d24a438f0368b9d298))
* in_progress and declined statuses, so agents and people can record decisions ([802168f](https://github.com/gowtom-tech/earful/commit/802168ff5c74e34622c2ac4ed397cedaa68b05ea))
* purgeDelivered removes deliveries delivered before a cutoff (experimental) ([4f30b7f](https://github.com/gowtom-tech/earful/commit/4f30b7f2697d89510fbbff02af29060ed4a73341))


### Bug Fixes

* purging delivered events is optional on the outbox interface, so stores written before it still build ([4e82f8c](https://github.com/gowtom-tech/earful/commit/4e82f8c3194368ff3e84804ba35a323072526168))

## [0.2.1](https://github.com/gowtom-tech/earful/compare/v0.2.0...v0.2.1) (2026-11-09)

No user-facing changes in this package: released in step with the other packages.

## [0.2.0](https://github.com/gowtom-tech/earful/compare/v0.1.0...v0.2.0) (2026-11-09)

Between 0.1.0 and 0.2.0, prerelease snapshots (`0.1.1-cl.N` for ChooseLocal, `0.1.1-algo.N` for Algomancer) were vendored into those apps. They were not releases; their changes are listed here.

### ⚠ BREAKING CHANGES

* **dotnet:** stored and forwarded attachments are no longer the uploaded bytes, and damaged files or files declaring huge dimensions are refused with 400. FeedbackValidator.Validate and ValidateFiles take an optional AttachmentOptions (recompile callers).
* **core:** stored and forwarded attachments are no longer the uploaded bytes, and files that are damaged or declare huge dimensions are now refused with 400. Set attachments.dangerouslyKeepOriginalFiles to keep the old bytes (not recommended).

### Features

* **core:** add a structural sanitizer for attachments, with a crafted golden corpus ([197b6c2](https://github.com/gowtom-tech/earful/commit/197b6c242395abdaa8a2c6ce09f6280b12deee85))
* **core:** durable report events through a transactional outbox (experimental) ([c503203](https://github.com/gowtom-tech/earful/commit/c503203bfa03f784ecc7e400c25c81e490ef0162))
* **core:** open status set and actor, reason, links on status_changed events ([34a4f15](https://github.com/gowtom-tech/earful/commit/34a4f15cc43a5831b97eaf0f041ec4a222087aad))
* **core:** sanitize every attachment by default, with sanitizer and scanner hooks ([13b44ea](https://github.com/gowtom-tech/earful/commit/13b44ea8756f80278c9e40aef9c4b1af9996f395))
* **core:** send nosniff on every response and add attachmentHeaders() for serving stored files ([78ff918](https://github.com/gowtom-tech/earful/commit/78ff91814b9b2a3372735527754428a168281176))
* **dotnet:** sanitize every attachment by default, with sanitizer and scanner hooks ([222eddd](https://github.com/gowtom-tech/earful/commit/222eddd0949182427fad3118d33cd24a9fe0c57e))
* zero GPS tracks in videos instead of refusing them, and fix the re-review findings ([b811414](https://github.com/gowtom-tech/earful/commit/b8114142560ce24d2e53be826d4be3a512c1b74b))


### Bug Fixes

* bound MP4 nesting and close the sanitizer gaps found in review ([42d0e9f](https://github.com/gowtom-tech/earful/commit/42d0e9f92769d5423c367cb8b2dd600f4bcd2f57))
* bound MP4 sample-table work by bytes, not declared counts ([7689d7f](https://github.com/gowtom-tech/earful/commit/7689d7f9d8a797ef90818dfefb7f178644552400))
* **core:** a failed submit leaves none of its files behind ([6116502](https://github.com/gowtom-tech/earful/commit/61165022509fb48a43632821aa60a3ae242c513d))
* **core:** build sanitized pictures from merged ranges, not a view per part ([1b276e0](https://github.com/gowtom-tech/earful/commit/1b276e0bf9c240737ac4238ffa7778f9b0b17af7))
* **core:** close the connection when answering before the body is read ([9d1e13b](https://github.com/gowtom-tech/earful/commit/9d1e13bf60b6f4f4dc288e51812d3bf4f45e480e))
* **core:** let a client finish sending before closing an early-answered connection ([11450f5](https://github.com/gowtom-tech/earful/commit/11450f5674c2a4d574d68e3d7092f17e60100ecd))
* **dotnet:** use checked arithmetic for MP4 sample-table run lengths ([1c99150](https://github.com/gowtom-tech/earful/commit/1c99150aeea68c9acd5ff25a79dde56141a755b2))
* **events:** a relay that stops hands its leases back without spending an attempt ([115365c](https://github.com/gowtom-tech/earful/commit/115365c544e2a8432f35fc936b04231c0ee3b44f))
* **events:** lease tokens, and no publish that could outlast its lease ([099d843](https://github.com/gowtom-tech/earful/commit/099d843c746715e6ef8310ca446abac6b0225be3))
* **events:** the background relay runs each publisher on its own schedule ([e07b6c7](https://github.com/gowtom-tech/earful/commit/e07b6c7bac8969a8c9d1d9f7feefde8869d8a5c8))


### Documentation

* a report store that fails after saving leaves a report without its files ([b9e7613](https://github.com/gowtom-tech/earful/commit/b9e76138a70c5962524ed337be0e0f88f0afab11))

## 0.1.0 (2026-11-07)

### ⚠ BREAKING CHANGES

* every package, namespace, element, event, CSS property and environment variable was renamed from feedback-relay to Earful. No version had been published under the old names.

### Features

* **core:** contract v1, validation, byte sniffing, ordering and the fetch handler ([95d8bda](https://github.com/gowtom-tech/earful/commit/95d8bdae2469416a9c08d7f35ff78130c1916a28))
* Discord, Slack and email notifiers; PostgreSQL, MongoDB, S3 and Azure Blob stores ([35ac8ef](https://github.com/gowtom-tech/earful/commit/35ac8ef24c8a15701d7b531e974a789fc9ba7eff))


### Code Refactoring

* rename the project to Earful ([ad53675](https://github.com/gowtom-tech/earful/commit/ad53675fc1c6c58dfd7d78e19d7520cf1d75f3c0))
