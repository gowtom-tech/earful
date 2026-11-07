import { DeleteObjectsCommand, GetObjectCommand, NoSuchKey, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { AcceptedFile, FileStore, StoredFile } from "@feedback-relay/core";

export interface S3FileStoreOptions {
  /** A private bucket. Never give it a public policy: reports can show personal data. */
  bucket: string;
  /** Prepended to every key, e.g. "feedback/". Default "". */
  prefix?: string;
  /** Default "AES256" (SSE-S3). Set null for providers that refuse the header. */
  serverSideEncryption?: "AES256" | "aws:kms" | null;
}

/**
 * Screenshots and recordings in an S3-compatible bucket, as `{prefix}{reportId}/{n}.{ext}`: our
 * names, never the visitor's. Works with AWS S3, Cloudflare R2, MinIO, Backblaze B2 and others.
 * Objects are written without any ACL, so they stay as private as the bucket.
 */
export class S3FileStore implements FileStore {
  readonly #s3: S3Client;
  readonly #options: S3FileStoreOptions;

  constructor(s3: S3Client, options: S3FileStoreOptions) {
    this.#s3 = s3;
    this.#options = options;
  }

  #key = (reportId: string, n: number, ext: string) => `${this.#options.prefix ?? ""}${reportId}/${n}.${ext}`;

  async save(reportId: string, files: readonly AcceptedFile[]): Promise<StoredFile[]> {
    const sse = this.#options.serverSideEncryption === undefined ? "AES256" : this.#options.serverSideEncryption;
    const stored: StoredFile[] = [];
    for (const [i, file] of files.entries()) {
      const key = this.#key(reportId, i + 1, file.extension);
      await this.#s3.send(
        new PutObjectCommand({
          Bucket: this.#options.bucket,
          Key: key,
          Body: file.bytes,
          ContentType: file.contentType,
          // Shown as a download, never rendered inline by a browser on the storage domain.
          ContentDisposition: "attachment",
          ...(sse ? { ServerSideEncryption: sse } : {}),
        }),
      );
      stored.push({ key, contentType: file.contentType, size: file.bytes.length });
    }
    return stored;
  }

  async read(key: string): Promise<Uint8Array | null> {
    try {
      const res = await this.#s3.send(new GetObjectCommand({ Bucket: this.#options.bucket, Key: key }));
      return res.Body ? await res.Body.transformToByteArray() : null;
    } catch (error) {
      if (error instanceof NoSuchKey || (error as { name?: string }).name === "NoSuchKey") return null;
      throw error;
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      await this.#s3.send(
        new DeleteObjectsCommand({
          Bucket: this.#options.bucket,
          Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
  }
}
