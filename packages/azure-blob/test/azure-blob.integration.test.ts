import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { sampleFile } from "@feedback-relay/core/testing";
import { fileStoreConformance, services, uniqueName } from "@feedback-relay/test-support";
import { afterAll, describe, expect, it } from "vitest";
import { AzureBlobFileStore } from "../src/index.js";

// Azurite's well-known development account (public, documented by Microsoft; not a secret).
const ACCOUNT = "devstoreaccount1";
const KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const service = new BlobServiceClient(services.azuriteBlobUrl, new StorageSharedKeyCredential(ACCOUNT, KEY));
const containers: string[] = [];

function freshContainer() {
  const name = uniqueName("fr-test").replaceAll("_", "-").toLowerCase();
  containers.push(name);
  return service.getContainerClient(name);
}

afterAll(async () => {
  for (const name of containers) await service.getContainerClient(name).deleteIfExists();
});

fileStoreConformance("AzureBlobFileStore", async () => new AzureBlobFileStore(freshContainer()));

describe("Azure Blob specifics", () => {
  it("creates the container private, and sets the content type", async () => {
    const container = freshContainer();
    await new AzureBlobFileStore(container).save("r1", [
      { index: 0, kind: "webm", contentType: "video/webm", extension: "webm", bytes: sampleFile("webm") },
    ]);
    const props = await container.getProperties();
    expect(props.blobPublicAccess).toBeUndefined();
    const blob = await container.getBlockBlobClient("r1/1.webm").getProperties();
    expect(blob.contentType).toBe("video/webm");
    expect(blob.contentDisposition).toBe("attachment");
  });
});
