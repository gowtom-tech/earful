import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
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

  /**
   * Sends raw HTTP over one keep-alive socket: the head (and `bodyBytes` of the body), then reads
   * until the server either closes the socket or goes quiet. Returns what came back and whether the
   * server closed.
   */
  async function raw(head: string, bodyBytes: number) {
    const port = Number(new URL(base).port);
    return new Promise<{ response: string; closed: boolean }>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      let response = "";
      let quiet: NodeJS.Timeout | undefined;
      const done = (closed: boolean) => {
        clearTimeout(quiet);
        socket.destroy();
        resolve({ response, closed });
      };
      socket.on("data", (d) => {
        response += d.toString("latin1");
        clearTimeout(quiet);
        quiet = setTimeout(() => done(false), 500);
      });
      socket.on("end", () => done(true));
      socket.on("error", () => done(true));
      socket.write(head);
      if (bodyBytes) socket.write(Buffer.alloc(bodyBytes, 0x61));
    });
  }

  it("closes the connection when it answers before reading the body, so no request queues behind it", async () => {
    // Refused from Content-Length alone: the 11 MiB body is never read. Keeping this socket alive
    // would leave the next request on it stuck behind bytes nobody reads (the contract suite's
    // "415 after 413" timeout, about 1 run in 40).
    const big = await raw(
      "POST /api/feedback HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: 11534336\r\n\r\n",
      64 * 1024,
    );
    expect(big.response).toMatch(/^HTTP\/1\.1 413 /);
    expect(big.response.toLowerCase()).toContain("connection: close");
    expect(big.closed).toBe(true);

    const unsupported = await raw(
      "POST /api/feedback HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 400000\r\n\r\n",
      1000,
    );
    expect(unsupported.response).toMatch(/^HTTP\/1\.1 415 /);
    expect(unsupported.closed).toBe(true);
  });

  it("keeps the connection alive when the body was read", async () => {
    const body = JSON.stringify({ message: "keep me alive" });
    const ok = await raw(
      `POST /api/feedback HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
      0,
    );
    expect(ok.response).toMatch(/^HTTP\/1\.1 202 /);
    expect(ok.response.toLowerCase()).not.toContain("connection: close");
    expect(ok.closed).toBe(false);
  });
});
