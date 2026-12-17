# @earful-dev/s3

S3-compatible file store for Earful. Works with AWS S3, Cloudflare R2, MinIO, Backblaze B2 and
others. Stores screenshots and recordings as `{prefix}{reportId}/{n}.{ext}` in a private bucket.

```sh
npm install @earful-dev/core @earful-dev/s3 @aws-sdk/client-s3
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { S3FileStore } from "@earful-dev/s3";
import { S3Client } from "@aws-sdk/client-s3";

const s3 = new S3Client({ region: process.env.AWS_REGION });

export const POST = createFeedbackHandler({
  store,
  files: new S3FileStore(s3, { bucket: "feedback-files" }),
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL })],
});
```

Objects are written without any ACL, so they stay as private as the bucket. `ContentDisposition`
is set to `attachment`, and server-side encryption defaults to `AES256` (set `serverSideEncryption`
to `null` for providers that refuse the header). Files use server-chosen names, never the visitor's
filenames.

Pass `prefix` to prepend a path to every key. Credentials and region come from the `S3Client` you
pass, so configure it as usual (an `endpoint` and `forcePathStyle` for R2, MinIO or LocalStack).

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/s3/CHANGELOG.md).
