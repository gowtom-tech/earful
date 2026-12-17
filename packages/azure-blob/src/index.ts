import type { ContainerClient } from "@azure/storage-blob";
import type { AcceptedFile, FileStore, StoredFile } from "@earful-dev/core";

/**
 * Screenshots and recordings in an Azure Blob Storage container, as `{reportId}/{n}.{ext}`: our
 * names, never the visitor's. The container is created on first use with no public access; an
 * existing container is used as it is, so keep it private.
 */
export class AzureBlobFileStore implements FileStore {
  readonly #container: ContainerClient;
  #ready: Promise<unknown> | null = null;

  /** `container`: e.g. `BlobServiceClient.fromConnectionString(cs).getContainerClient("feedback-files")`. */
  constructor(container: ContainerClient) {
    this.#container = container;
  }

  #ensureContainer(): Promise<unknown> {
    // No `access` option: the container is private. Retried on the next save if creating it failed.
    this.#ready ??= this.#container.createIfNotExists().catch((error: unknown) => {
      this.#ready = null;
      throw error;
    });
    return this.#ready;
  }

  async save(reportId: string, files: readonly AcceptedFile[]): Promise<StoredFile[]> {
    await this.#ensureContainer();
    const stored: StoredFile[] = [];
    for (const [i, file] of files.entries()) {
      const key = `${reportId}/${i + 1}.${file.extension}`;
      await this.#container.getBlockBlobClient(key).uploadData(file.bytes, {
        blobHTTPHeaders: { blobContentType: file.contentType, blobContentDisposition: "attachment" },
      });
      stored.push({ key, contentType: file.contentType, size: file.bytes.length });
    }
    return stored;
  }

  async read(key: string): Promise<Uint8Array | null> {
    const blob = this.#container.getBlockBlobClient(key);
    try {
      return new Uint8Array(await blob.downloadToBuffer());
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null;
      throw error;
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      try {
        await this.#container.getBlockBlobClient(key).deleteIfExists();
      } catch (error) {
        // deleteIfExists only absorbs BlobNotFound; with no container there is nothing to delete.
        if ((error as { code?: string }).code === "ContainerNotFound") return;
        throw error;
      }
    }
  }
}
