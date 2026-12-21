# Changelog

## [0.2.9](https://github.com/gowtom-tech/earful/compare/java-v0.2.8...java-v0.2.9) (2026-12-21)


### Features

* **sqlite:** add SQLite report, outbox, and file stores for TypeScript, .NET, and Java ([#13](https://github.com/gowtom-tech/earful/issues/13)) ([2fc507b](https://github.com/gowtom-tech/earful/commit/2fc507b90df0f126354b3bdc29ac1bcd497682d8))

## [0.2.8](https://github.com/gowtom-tech/earful/compare/java-v0.2.7...java-v0.2.8) (2026-12-19)


### Bug Fixes

* **ci:** align Playwright demo selectors, dotnet coverage path and S3 service, and Java relay test ([5d55381](https://github.com/gowtom-tech/earful/commit/5d553812f7c9a11c0238d4c081dce04a1d3e2ece))

## [0.2.7](https://github.com/gowtom-tech/earful/compare/java-v0.2.6...java-v0.2.7) (2026-11-19)


### Features

* **java:** CloudEvents for report.created and report.status_changed, byte for byte the golden files ([5c979fb](https://github.com/gowtom-tech/earful/commit/5c979fb7c422c5d8cd88b3f87752d3174b1967ec))
* **java:** earful-webhook, a report-event publisher signed per Standard Webhooks ([a84a6ea](https://github.com/gowtom-tech/earful/commit/a84a6eae6a654be120d83cc27e9805d8b204a456))
* **java:** earful.slack.webhook-url adds the Slack notifier in Spring Boot ([6784b7c](https://github.com/gowtom-tech/earful/commit/6784b7c8ed15e2d6c0eee2a84954e0abc0ec6a02))
* **java:** EventingStore writes created and status_changed events through the outbox ([e7ef145](https://github.com/gowtom-tech/earful/commit/e7ef1453804ec95d69c61d8276194702d09cf8a7))
* **java:** EventRelay moves events from the outbox to each publisher ([08527dd](https://github.com/gowtom-tech/earful/commit/08527ddd6b33aab6e1ac03f999df110652c20869))
* **java:** FeedbackService.Builder takes a System.Logger, and build() refuses contradictory settings ([3b2c394](https://github.com/gowtom-tech/earful/commit/3b2c3949958409328c757dfa53eb57e3b1e3c8ab))
* **java:** FeedbackServlet, the feedback endpoint for any servlet container ([0d95782](https://github.com/gowtom-tech/earful/commit/0d95782daa01ed66cc2d9e2a6b8b8e3201e5ba01))
* **java:** NotificationQueue reports its queued file bytes and can wait until idle ([11a47bc](https://github.com/gowtom-tech/earful/commit/11a47bc557819031faea3118dc16e645096b9af0))
* **java:** PostgresFeedbackStore is an event outbox, in the tables the other stores use ([8354670](https://github.com/gowtom-tech/earful/commit/8354670d23e33a3f6469a7ce8179d09f0802bccb))
* **java:** RateLimitKeys.forIp, one rate-limit bucket per IPv4 address or IPv6 /64 ([b800c87](https://github.com/gowtom-tech/earful/commit/b800c87fd067307d2ead0e39e56e83a8b661155a))
* **java:** read the picture size VP8, VP9, H.264 and HEVC streams declare ([a4551ae](https://github.com/gowtom-tech/earful/commit/a4551aee6a166a34a8895747a7b819933957fd09))
* **java:** spans and report and notification counters from the submission service ([3a7e4da](https://github.com/gowtom-tech/earful/commit/3a7e4dab8a02a361cc7473d900beb979f3c86c97))
* **java:** Spring Boot auto-configuration mounts the feedback endpoint from properties ([9aae932](https://github.com/gowtom-tech/earful/commit/9aae93297578dd58a0f9793a86a52cd71f3d403e))
* **java:** Spring Boot sends Earful's telemetry to the application's OpenTelemetry bean ([9475bc9](https://github.com/gowtom-tech/earful/commit/9475bc915a2eb7121f263c6fd96bee435b91f770))
* **java:** Spring Boot turns on a webhook publisher and the event relay from properties ([1a04464](https://github.com/gowtom-tech/earful/commit/1a044646508cd28a4c810228c35fdb622819aa4c))
* **java:** the adapter interfaces: report and triage stores, file store, notifier, dispatcher, rate limiter, human check, sanitizers and scanners ([e6ae96f](https://github.com/gowtom-tech/earful/commit/e6ae96f78b3c0d47f27e2954a63c2e770995926f))
* **java:** the event outbox in earful-core, with the memory store's and a contract every store runs ([7f31468](https://github.com/gowtom-tech/earful/commit/7f31468ebbea9abd4abfdb88ce117a3ecf24143f))
* **java:** the event relay's delivery spans, counters and gauges ([4c8ecd6](https://github.com/gowtom-tech/earful/commit/4c8ecd66a3ae65eeed944af9915816179f393f02))
* **java:** the multipart/form-data parser for the servlet endpoint ([5d7546b](https://github.com/gowtom-tech/earful/commit/5d7546bafafe8443ac13d098e60956d9c616fbcd))
* **java:** the picture parsers of the structural sanitizer (PNG, JPEG, GIF, WebP), byte-identical to .NET and TypeScript ([d108f86](https://github.com/gowtom-tech/earful/commit/d108f86201186ad94111fc1fb2a46dca678fe4c4))
* **java:** the PostgreSQL report store, sharing tables with the TypeScript and .NET stores ([a82b785](https://github.com/gowtom-tech/earful/commit/a82b78519b449e9e9a61ddcdb309d27afdeca84f))
* **java:** the S3 file store ([285ccbc](https://github.com/gowtom-tech/earful/commit/285ccbc067a1aa30d455505328ff792f1039fad4))
* **java:** the Slack notifier, each report as a message through an incoming webhook ([030ef21](https://github.com/gowtom-tech/earful/commit/030ef21269d3b98166b625fa4e3dc5358229d646))
* **java:** the submission service, notification queue, rate limiter and in-memory adapters, as signatures ([aa3ed25](https://github.com/gowtom-tech/earful/commit/aa3ed25545305b8c6c14f5ed01e1de5b359148e1))
* **java:** the submission service, notification queue, rate limiter and in-memory stores ([03d1ea8](https://github.com/gowtom-tech/earful/commit/03d1ea8ebd105433b2f47f3a9fae0a39056d0d0b))
* **java:** the triage API counts decisions in earful.decisions ([54ae0b2](https://github.com/gowtom-tech/earful/commit/54ae0b2d1347ffaf799957a08512ae8559f52e1f))
* **java:** the triage API servlet, on a strict JSON reader shared with the feedback endpoint ([d266a5c](https://github.com/gowtom-tech/earful/commit/d266a5c3cbe344ecfc1d5f818c755e30c8b86016))
* **java:** the video parsers of the structural sanitizer (MP4, WebM), byte-identical to .NET and TypeScript ([5becab6](https://github.com/gowtom-tech/earful/commit/5becab6d2376b0e6faa1f31163750d9bce7ce5fe))
* **java:** validation, default messages, report refs and notification text ([7c063ef](https://github.com/gowtom-tech/earful/commit/7c063ef9ac0f30a24fcab7deaa28d05e917811af))


### Bug Fixes

* **java:** a file scan times out after 30 seconds, as in TypeScript and .NET ([47ac163](https://github.com/gowtom-tech/earful/commit/47ac163dc052624b18f385578e5788f6b1507035))
* **java:** a notifier stuck past its timeout holds one notification, not one per report ([68f645d](https://github.com/gowtom-tech/earful/commit/68f645d9eb57397ab13c59168512ecc313d55787))
* **java:** at most 1024 multipart parts, and JSON that is not UTF-8 is malformed ([9ad55d8](https://github.com/gowtom-tech/earful/commit/9ad55d88c1a7a1dcdb5de94991005cd7eda73a23))
* **java:** clean visitor text by the contract's own whitespace, control and page rules ([d60dba9](https://github.com/gowtom-tech/earful/commit/d60dba91b8723fb6bc882c56218cfbfbaeb9d04f))
* **java:** drop payloads hidden in a truecolor PLTE, extra GIF extension blocks and chunks nested in WebP frames ([d2161bd](https://github.com/gowtom-tech/earful/commit/d2161bd0e7b5d2045c9104be8646ab91785967d4))
* **java:** findings of the Java adapters' security review ([a351e08](https://github.com/gowtom-tech/earful/commit/a351e0856c9f1a790153b9030d7eda948038c320))
* **java:** keep the WebP frame after an odd-sized one aligned ([009879c](https://github.com/gowtom-tech/earful/commit/009879ce49bbf5e728c7d9551f0816cb981aaaea))
* **java:** MP4 checks every picture sample entry's codec and SPS, whatever the track's handler ([db9cc04](https://github.com/gowtom-tech/earful/commit/db9cc04fc3c0dca67ef5ef2146c5d4c42acda784))
* **java:** MP4 video must be H.264 or HEVC with every SPS checked, and unused mdat bytes, text tracks and unknown boxes are zeroed ([563c9af](https://github.com/gowtom-tech/earful/commit/563c9afe41ab2eefbb2d398dc19ba9560c289957))
* **java:** no orphan files whatever a store throws, a null context refused first, dangerous settings logged, and a monotonic rate limiter ([304ec30](https://github.com/gowtom-tech/earful/commit/304ec3067e2290005b35ebd1007a0960abfc0e9d))
* **java:** postgres store reads reports with several attachments ([cd41649](https://github.com/gowtom-tech/earful/commit/cd41649df088ec51786159a3834d914b11c47944))
* **java:** send the visitor's IP to the challenge verifier only when the host sets remoteIp ([1bb8f06](https://github.com/gowtom-tech/earful/commit/1bb8f06c46d33057c52e63bdb3329a98a8b07bdd))
* **java:** the sanitizer parsers pass Error Prone and NullAway, and their complexity is known debt like the other languages ([d5c08ae](https://github.com/gowtom-tech/earful/commit/d5c08ae87871da4533def2d8c1c8d78f5bfbf4e4))
* **java:** WebM must be VP8 or VP9 with every frame's own size checked, and nothing hides in Chapters, SeekHead or the EBML header ([f904974](https://github.com/gowtom-tech/earful/commit/f9049741407865ce1e2a42866482b878e3186e13))
* **java:** WebM voids Cues and elements a player does not need, caps track numbers, and refuses repeated header fields ([31a4a7a](https://github.com/gowtom-tech/earful/commit/31a4a7a8c827fbdbee8da3f79e2f4bed296eaf3e))
* **java:** zero every GPS run in MP4 metadata tracks, keep every frame of an animated WebP, and decide kept mdat boxes in linear time ([502786d](https://github.com/gowtom-tech/earful/commit/502786dcb8f737659fe6490b0b53af7885142786))


### Documentation

* turning on Java's telemetry, and which languages emit the relay's instruments ([ff17e7b](https://github.com/gowtom-tech/earful/commit/ff17e7b9cf3787f61291db81dfe41cf898414986))
