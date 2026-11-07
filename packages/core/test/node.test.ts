import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inlineDispatcher } from "../src/dispatch.js";
import { createFeedbackHandler } from "../src/http.js";
import { toNodeListener } from "../src/node.js";
import { MemoryFeedbackStore, MemoryFileStore, sampleFile, silentLogger } from "../src/testing.js";

const store = new MemoryFeedbackStore();
const server = createServer(
  toNodeListener(
    createFeedbackHandler({ store, files: new MemoryFileStore(), dispatcher: inlineDispatcher, logger: silentLogger, rateLimiter: false }),
  ),
);
let base = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("toNodeListener", () => {
  it("serves the handler over node:http, multipart included", async () => {
    const form = new FormData();
    form.append("message", "over the wire");
    form.append("files", new Blob([sampleFile("png", 2048) as BlobPart]), "x.png");
    const res = await fetch(`${base}/api/feedback`, { method: "POST", body: form });
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    expect(store.reports.get(id)?.files[0]?.size).toBe(2048);
  });
});
