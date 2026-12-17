# @earful-dev/clamav

**Experimental.** Scans every Earful attachment with [ClamAV](https://www.clamav.net/)'s `clamd`
before it is stored or forwarded, streaming the bytes over TCP (`INSTREAM`); nothing touches disk.
No dependencies.

```sh
npm install @earful-dev/clamav
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { ClamAvScanner } from "@earful-dev/clamav";

export const POST = createFeedbackHandler({
  store,
  attachments: { scanner: new ClamAvScanner({ host: "clamav", port: 3310 }) },
});
```

Earful fails closed: an infected file, an unreachable `clamd` or a timeout (30 s by default) withholds
the file. The report is still kept and the notification says "1 file withheld (failed scan)". Only
`attachments.dangerouslyFailOpenOnScanError` changes that, and it logs an error at startup.

Run `clamd` next to your app, for example the multi-arch `clamav/clamav-debian` image, which keeps its
signatures fresh with freshclam. It needs a minute and about 1.5 GB of memory to load them.
`scanner.ping()` answers whether `clamd` is up, for health checks.

Tested against `clamav/clamav-debian:1.4.3`. See [docs/attachment-security.md](https://github.com/gowtom-tech/earful/blob/main/docs/attachment-security.md).

See [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/clamav/CHANGELOG.md).
