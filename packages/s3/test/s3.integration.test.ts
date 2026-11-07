import { CreateBucketCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { sampleFile } from "@feedback-relay/core/testing";
import { fileStoreConformance, services, uniqueName } from "@feedback-relay/test-support";
import { beforeAll, describe, expect, it } from "vitest";
import { S3FileStore } from "../src/index.js";

const s3 = new S3Client({
  endpoint: services.s3Endpoint,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
const bucket = uniqueName("fr-test").replaceAll("_", "-").toLowerCase();

beforeAll(async () => {
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
});

fileStoreConformance("S3FileStore", async () => new S3FileStore(s3, { bucket, serverSideEncryption: null }));

describe("S3 specifics", () => {
  it("applies the prefix and stores the content type", async () => {
    const store = new S3FileStore(s3, { bucket, prefix: "feedback/", serverSideEncryption: null });
    const [stored] = await store.save("r1", [
      { index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: sampleFile("png") },
    ]);
    expect(stored?.key).toBe("feedback/r1/1.png");
    const head = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: "feedback/r1/1.png" }));
    expect(head.ContentType).toBe("image/png");
    expect(head.ContentDisposition).toBe("attachment");
  });
});
