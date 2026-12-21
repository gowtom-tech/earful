# Changelog

Earful.* (.NET). Written by Release Please from Conventional Commits; the entries up to 0.2.1 were generated the same way when per-package changelogs began.

## [0.2.9](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.8...dotnet-v0.2.9) (2026-12-21)


### Features

* **sqlite:** add SQLite report, outbox, and file stores for TypeScript, .NET, and Java ([#13](https://github.com/gowtom-tech/earful/issues/13)) ([2fc507b](https://github.com/gowtom-tech/earful/commit/2fc507b90df0f126354b3bdc29ac1bcd497682d8))

## [0.2.8](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.7...dotnet-v0.2.8) (2026-12-19)


### Bug Fixes

* **dotnet:** anonymizing an event keeps its trace context ([d5153ca](https://github.com/gowtom-tech/earful/commit/d5153cacdc764fceab8e1da0939f702dff0a64e1))

## [0.2.7](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.6...dotnet-v0.2.7) (2026-11-19)


### Features

* rate-limit key helpers giving one bucket per IPv4 address or IPv6 /64 ([24b55db](https://github.com/gowtom-tech/earful/commit/24b55db7384ccae86e016576a3b1b960b3ce56d3))


### Bug Fixes

* Bump the nuget-minor-and-patch group with 1 update ([#14](https://github.com/gowtom-tech/earful/issues/14)) ([5157a12](https://github.com/gowtom-tech/earful/commit/5157a1227f2cc8d6345d5046c491a9ea819e5fb9))
* **dotnet:** clean visitor text by the contract's own whitespace, control and page rules ([bf16ad3](https://github.com/gowtom-tech/earful/commit/bf16ad309f6d43124b391c3daf151f757bf08ed7))
* **dotnet:** Discord and Slack notifiers escape visitor markup and cap whole characters ([61db721](https://github.com/gowtom-tech/earful/commit/61db721df90243e434119ab652977325911368e0))
* **dotnet:** drop payloads hidden in a truecolor PLTE, extra GIF extension blocks and chunks nested in WebP frames ([4cb132e](https://github.com/gowtom-tech/earful/commit/4cb132ecf9c77d4b37f524ac5e89a391e0feef8f))
* **dotnet:** give each feedback endpoint its own rate-limit buckets ([3351dff](https://github.com/gowtom-tech/earful/commit/3351dff765da33fc94b4390ea7c2dcbee76d9ac5))
* **dotnet:** MP4 video must be H.264 or HEVC with every SPS checked, and unused mdat bytes, text tracks and unknown boxes are zeroed ([f0b3a41](https://github.com/gowtom-tech/earful/commit/f0b3a41219c6b419600d7de049c9eb60f62d49dd))
* **dotnet:** never size the request buffer from Content-Length, and refuse the media type before reading ([99b2c4c](https://github.com/gowtom-tech/earful/commit/99b2c4ce8a608fee9c8b31d821b21c6ea7c609d6))
* **dotnet:** send the visitor's IP to the challenge verifier only when the host sets RemoteIp ([8f9641c](https://github.com/gowtom-tech/earful/commit/8f9641cbcef26398588dbb79a5f4eac553f430c0))
* **dotnet:** WebM must be VP8 or VP9 with every frame's own size checked, and nothing hides in side elements ([b546d75](https://github.com/gowtom-tech/earful/commit/b546d75ced253252b73df05eb590d286380e5e10))


### Documentation

* bring the READMEs up to date and drop references to private projects before going public ([99a392e](https://github.com/gowtom-tech/earful/commit/99a392e006992b045d99add6514ad9ba33d55c1f))

## [0.2.6](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.5...dotnet-v0.2.6) (2026-11-11)


### Features

* **dotnet:** a honeypot field and an optional human check, with a Cloudflare Turnstile verifier ([b2c84cd](https://github.com/gowtom-tech/earful/commit/b2c84cd9f8b75af5aa635be04322b7243291ee7b))
* **spam:** merge the .NET honeypot and human check ([7cc9c05](https://github.com/gowtom-tech/earful/commit/7cc9c05036b941d7bc4b72d062e5d9818ec0fc07))

## [0.2.5](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.4...dotnet-v0.2.5) (2026-11-11)


### Features

* **telemetry:** count decisions by the status set and the kind of actor ([cc4f54f](https://github.com/gowtom-tech/earful/commit/cc4f54f5f946e90702be2a37cc0a68f4e703536d))

## [0.2.4](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.3...dotnet-v0.2.4) (2026-11-10)


### Features

* **telemetry:** queued notifications and event deliveries stay in the report's trace ([4c0c2f4](https://github.com/gowtom-tech/earful/commit/4c0c2f475780ccbf7c79aed017a31ce1543d1691))

## [0.2.3](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.2...dotnet-v0.2.3) (2026-11-10)


### Features

* **dotnet:** events carry the W3C trace context they were written in (CloudEvents distributed tracing) ([a8e228b](https://github.com/gowtom-tech/earful/commit/a8e228b0c127bf28562b2f36563cf8dd1987cf4d))
* **dotnet:** OpenTelemetry spans, metrics and a log record per report, from System.Diagnostics only ([73b438e](https://github.com/gowtom-tech/earful/commit/73b438e29c9d1f1e9d3ad4933f2f2db5bfcae0b4))

## [0.2.2](https://github.com/gowtom-tech/earful/compare/dotnet-v0.2.1...dotnet-v0.2.2) (2026-11-10)


### Features

* **dotnet:** Earful.Email, an email notifier with your own transport ([d970b3d](https://github.com/gowtom-tech/earful/commit/d970b3d29984fcd483dd6814ecc1067f08e7f1ea))
* **dotnet:** Earful.S3, screenshots and recordings in an S3-compatible bucket, as the TypeScript store keeps them ([18d589a](https://github.com/gowtom-tech/earful/commit/18d589a77120e66d5defe7cd150fc7ede88cc90e))
* **dotnet:** Earful.Slack, a Slack incoming-webhook notifier ([33b8dc4](https://github.com/gowtom-tech/earful/commit/33b8dc4b9b99d76ddef7ff0a8a2e1d812ab1637c))
* **dotnet:** MapEarfulTriage, the triage API: list, read, download files and decide on reports with a bearer token ([d8eee2f](https://github.com/gowtom-tech/earful/commit/d8eee2fa231e4af1832c76b362b9f78c8e0035da))
* **dotnet:** PostgresFileStore, files as bytea rows in the table the TypeScript store uses ([e11860e](https://github.com/gowtom-tech/earful/commit/e11860e46f30253ec96917eba13821242431bc46))
* **dotnet:** PurgeDeliveredAsync removes deliveries delivered before a cutoff (experimental) ([7a7eaa9](https://github.com/gowtom-tech/earful/commit/7a7eaa9f75b8ef1c1ff6958d06544d452c1c560b))
* in_progress and declined statuses, so agents and people can record decisions ([802168f](https://github.com/gowtom-tech/earful/commit/802168ff5c74e34622c2ac4ed397cedaa68b05ea))


### Bug Fixes

* **discord:** a picture shown inside the embed counts as delivered ([ec5c6ab](https://github.com/gowtom-tech/earful/commit/ec5c6ab2a60c6daad96f839d77cc6f0f8f45229e))
* purging delivered events is optional on the outbox interface, so stores written before it still build ([4e82f8c](https://github.com/gowtom-tech/earful/commit/4e82f8c3194368ff3e84804ba35a323072526168))

## [0.2.1](https://github.com/gowtom-tech/earful/compare/v0.2.0...v0.2.1) (2026-11-09)

### Bug Fixes

* **dotnet:** Earful.SkiaSharp re-encodes PNGs compressed, not as raw pixels ([5b3a1fe](https://github.com/gowtom-tech/earful/commit/5b3a1feee6a3e855d8d17e780b3b0df04b0aa6d7))

## [0.2.0](https://github.com/gowtom-tech/earful/compare/v0.1.0...v0.2.0) (2026-11-09)

Between 0.1.0 and 0.2.0, prerelease snapshots (`0.1.1-cl.N` for ChooseLocal, `0.1.1-algo.N` for Algomancer) were vendored into those apps. They were not releases; their changes are listed here.

### ⚠ BREAKING CHANGES

* **dotnet:** stored and forwarded attachments are no longer the uploaded bytes, and damaged files or files declaring huge dimensions are refused with 400. FeedbackValidator.Validate and ValidateFiles take an optional AttachmentOptions (recompile callers).

### Features

* **dotnet:** add Earful.SkiaSharp re-encoder and Earful.ClamAV scanner ([77896eb](https://github.com/gowtom-tech/earful/commit/77896ebe0371351e581546d8f0e0bf81e36b5462))
* **dotnet:** durable report events through a transactional outbox (experimental) ([abec88c](https://github.com/gowtom-tech/earful/commit/abec88cd63d5e3a16158e39f37077a9eb5f0e1be))
* **dotnet:** Earful.Amqp, an AMQP 1.0 event publisher on AMQPNetLite (experimental) ([7a05452](https://github.com/gowtom-tech/earful/commit/7a0545285c5fed71ff105569cac3962756309270))
* **dotnet:** Earful.Aws, SQS and SNS event publishers (experimental) ([7b78c72](https://github.com/gowtom-tech/earful/commit/7b78c7278f5561782e00a01222967072e9580c76))
* **dotnet:** Earful.Webhook, a signed webhook event publisher (experimental) ([9a8573e](https://github.com/gowtom-tech/earful/commit/9a8573e0dda0f8e3cf8d7cfb023f059f86f4e962))
* **dotnet:** MongoDB event outbox embedded in the report document (experimental) ([afbb1af](https://github.com/gowtom-tech/earful/commit/afbb1af4f50456b2138b9d4814813ba047f7a46c))
* **dotnet:** open status set and actor, reason, links on status_changed events ([f69b4fd](https://github.com/gowtom-tech/earful/commit/f69b4fde04acd211519ed0c0c0f7c536555f16bf))
* **dotnet:** PostgreSQL event outbox in a feedback_outbox table (experimental) ([47f2651](https://github.com/gowtom-tech/earful/commit/47f2651b37b9e2d759e9576c1f7aa66fb5bb1dc5))
* **dotnet:** sanitize every attachment by default, with sanitizer and scanner hooks ([222eddd](https://github.com/gowtom-tech/earful/commit/222eddd0949182427fad3118d33cd24a9fe0c57e))
* zero GPS tracks in videos instead of refusing them, and fix the re-review findings ([b811414](https://github.com/gowtom-tech/earful/commit/b8114142560ce24d2e53be826d4be3a512c1b74b))


### Bug Fixes

* **amqp:** close connections given up on, and send nothing after a publish timed out ([707dfd3](https://github.com/gowtom-tech/earful/commit/707dfd371ae494c6004cb900c67bcf48905608ad))
* **aspnetcore:** a malformed multipart header is a 400, not a 500 ([bfe1be9](https://github.com/gowtom-tech/earful/commit/bfe1be9af6f5529d42a7215ef576942fb70ef647))
* **aws:** replace the characters SQS refuses with U+FFFD in the message body ([e46f221](https://github.com/gowtom-tech/earful/commit/e46f2216a96f389477701f31059a12b36294da72))
* bound MP4 nesting and close the sanitizer gaps found in review ([42d0e9f](https://github.com/gowtom-tech/earful/commit/42d0e9f92769d5423c367cb8b2dd600f4bcd2f57))
* bound MP4 sample-table work by bytes, not declared counts ([7689d7f](https://github.com/gowtom-tech/earful/commit/7689d7f9d8a797ef90818dfefb7f178644552400))
* **discord:** any failed upload still posts the text, once, on its own clock ([69ae3e0](https://github.com/gowtom-tech/earful/commit/69ae3e033e1fed6835449dcda2dc713feb8c8b46))
* **discord:** never log the webhook URL, and let the host set the timeout ([e35673c](https://github.com/gowtom-tech/earful/commit/e35673ca6fa448f73511c410f830788345ba8af4))
* **dotnet:** a failed submit leaves none of its files behind ([88ca8a3](https://github.com/gowtom-tech/earful/commit/88ca8a3afc6724d3391a063673001a3af295c7cc))
* **dotnet:** clean up a failed submit's files when the client disconnects too ([411150d](https://github.com/gowtom-tech/earful/commit/411150d0414a7b1217a3b490c92cefd75d963923))
* **dotnet:** declare dependency floors a host can meet ([882e6bd](https://github.com/gowtom-tech/earful/commit/882e6bd5953fe5b72d5aa24bc1ed52177a6bad2b))
* **dotnet:** decode animation frames on the frame they build on, within the pixel budget ([15d0f6e](https://github.com/gowtom-tech/earful/commit/15d0f6eadf8056d44e3d6f5327f4559491f3854a))
* **dotnet:** decode every frame of an animation in the Skia re-encoder ([8b514d7](https://github.com/gowtom-tech/earful/commit/8b514d7ce277aa45eb68d3d76520a3fd2306f38f))
* **dotnet:** merge adjacent kept parts and sum up sizes in the picture parsers ([7e8b23c](https://github.com/gowtom-tech/earful/commit/7e8b23c2023121bd6f2e5cca008e987dcbd17ebf))
* **dotnet:** use checked arithmetic for MP4 sample-table run lengths ([1c99150](https://github.com/gowtom-tech/earful/commit/1c99150aeea68c9acd5ff25a79dde56141a755b2))
* **events:** a relay that stops hands its leases back without spending an attempt ([115365c](https://github.com/gowtom-tech/earful/commit/115365c544e2a8432f35fc936b04231c0ee3b44f))
* **events:** lease tokens, and no publish that could outlast its lease ([099d843](https://github.com/gowtom-tech/earful/commit/099d843c746715e6ef8310ca446abac6b0225be3))
* **events:** the background relay runs each publisher on its own schedule ([e07b6c7](https://github.com/gowtom-tech/earful/commit/e07b6c7bac8969a8c9d1d9f7feefde8869d8a5c8))
* **mongodb:** a host without a database still starts ([4528157](https://github.com/gowtom-tech/earful/commit/4528157eeed1fd16d2c60874466ba408fa369110))
* **mongodb:** a retried anonymizeReporter still scrubs the reporter's waiting events ([3017d73](https://github.com/gowtom-tech/earful/commit/3017d7325e146da9aaa6d839aba9aace8530eff8))
* **postgres:** a retried anonymizeReporter still scrubs the reporter's waiting events ([5008caf](https://github.com/gowtom-tech/earful/commit/5008caf9a5ffd0ae57c91e184aeda4d23c6ff949))
* **postgres:** setStatus and anonymizeReporter work without the events migration ([286acd9](https://github.com/gowtom-tech/earful/commit/286acd9eb6cfa04b750375fb805f1360d8d553b7))
* **webhook:** a .NET verifier refuses a timestamp past the year 9999 instead of crashing ([d4ae42c](https://github.com/gowtom-tech/earful/commit/d4ae42cec10f9378a65b8bb22098a7ac5a74b2fd))
* **webhook:** refuse credentials in the webhook URL, without repeating them ([e59d6c6](https://github.com/gowtom-tech/earful/commit/e59d6c698f16eae1a48fdc47bfb93d503c8a26b2))

## 0.1.0 (2026-11-07)

### ⚠ BREAKING CHANGES

* every package, namespace, element, event, CSS property and environment variable was renamed from feedback-relay to Earful. No version had been published under the old names.

### Features

* **dotnet:** core library, ASP.NET Core endpoint and contract host ([b631a61](https://github.com/gowtom-tech/earful/commit/b631a616b1e0083baf338477fb6f1182d9bf1dfe))
* **dotnet:** Discord notifier, MongoDB, PostgreSQL and Azure Blob adapters, unit tests ([0a17710](https://github.com/gowtom-tech/earful/commit/0a17710d0514df3b0a2194345f423679c0e06bc6))


### Code Refactoring

* rename the project to Earful ([ad53675](https://github.com/gowtom-tech/earful/commit/ad53675fc1c6c58dfd7d78e19d7520cf1d75f3c0))
