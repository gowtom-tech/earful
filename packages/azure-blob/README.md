# @earful-dev/azure-blob

Azure Blob Storage file store for Earful. Stores screenshots and recordings as
`{reportId}/{n}.{ext}` in a private container, using the Azure SDK `@azure/storage-blob`.

```sh
npm install @earful-dev/core @earful-dev/azure-blob @azure/storage-blob
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { AzureBlobFileStore } from "@earful-dev/azure-blob";
import { BlobServiceClient } from "@azure/storage-blob";

const service = BlobServiceClient.fromConnectionString(process.env.AZURE_STORAGE!);
const container = service.getContainerClient("feedback-files");

export const POST = createFeedbackHandler({
  store,
  files: new AzureBlobFileStore(container),
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL })],
});
```

Files are stored with `ContentDisposition: attachment`, so they download rather than render
in a browser. The container is created on first use with no public access; an existing
container is used as-is, so keep it private. Files use server-chosen names (`{reportId}/1.png`),
never the visitor's filenames.

If saving fails, Earful still keeps the report and its notification says the files could not be
stored. Files reach the store only after Earful's structural sanitizer has made them safe.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/azure-blob/CHANGELOG.md).
