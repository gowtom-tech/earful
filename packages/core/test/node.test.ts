import { once } from "node:events";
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
   * Sends raw HTTP over one keep-alive socket: the head and `body` up to `first`, then, once a
   * response arrives, the rest of `body` (a client still uploading when it is answered). Reads until
   * the server closes the socket or goes quiet. Returns what came back, whether the server closed,
   * and whether the connection was reset (the client then may never see the answer).
   */
  async function raw(head: string, body: Buffer = Buffer.alloc(0), first = body.length) {
    const port = Number(new URL(base).port);
    return new Promise<{ response: string; closed: boolean; reset: boolean }>((resolve) => {
      const socket = connect(port, "127.0.0.1");
      let response = "";
      let quiet: NodeJS.Timeout | undefined;
      let sending = false;
      const done = (closed: boolean, reset: boolean) => {
        clearTimeout(quiet);
        socket.destroy();
        resolve({ response, closed, reset });
      };
      const waitQuietly = () => {
        clearTimeout(quiet);
        if (!sending) quiet = setTimeout(() => done(false, false), 500);
      };
      const sendRest = async () => {
        sending = true;
        for (let at = first; at < body.length; at += 64 * 1024) {
          if (!socket.write(body.subarray(at, at + 64 * 1024))) await once(socket, "drain");
        }
        sending = false;
        waitQuietly();
      };
      socket.on("data", (d) => {
        response += d.toString("latin1");
        if (first < body.length && !sending && response.includes("\r\n\r\n")) sendRest().catch(() => {});
        waitQuietly();
      });
      socket.on("end", () => done(true, false));
      socket.on("error", () => done(true, true));
      socket.write(head);
      if (first) socket.write(body.subarray(0, first));
    });
  }

  it("answers before reading the body, lets the client finish sending, then closes", async () => {
    // Refused from Content-Length alone: the 11 MiB body is never read. Keeping this socket alive
    // would leave the next request on it stuck behind bytes nobody reads (the contract suite's
    // "415 after 413" timeout, about 1 run in 40). Closing it while the client is still sending
    // resets the connection, and the client may lose the 413 (the contract suite's "413" against a
    // standalone host): the rest is read and dropped first.
    const length = 11 * 1024 * 1024;
    const big = await raw(
      `POST /api/feedback HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=b\r\nContent-Length: ${length}\r\n\r\n`,
      Buffer.alloc(length, 0x61),
      64 * 1024,
    );
    expect(big.response).toMatch(/^HTTP\/1\.1 413 /);
    expect(big.response.toLowerCase()).toContain("connection: close");
    expect(big).toMatchObject({ closed: true, reset: false });

    const unsupported = await raw(
      "POST /api/feedback HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nContent-Length: 400000\r\n\r\n",
      Buffer.alloc(400_000, 0x61),
      1000,
    );
    expect(unsupported.response).toMatch(/^HTTP\/1\.1 415 /);
    expect(unsupported).toMatchObject({ closed: true, reset: false });
  });

  it("answers a body that grows past the limit while read, lets the client finish, then closes", async () => {
    // No Content-Length: the limit is found while reading, and the rest must still be read and dropped.
    const piece = Buffer.alloc(64 * 1024, 0x61);
    const chunked = Buffer.concat([
      ...Array.from({ length: 176 }, () => Buffer.concat([Buffer.from("10000\r\n"), piece, Buffer.from("\r\n")])),
      Buffer.from("0\r\n\r\n"),
    ]);
    const big = await raw(
      "POST /api/feedback HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=b\r\nTransfer-Encoding: chunked\r\n\r\n",
      chunked,
      Math.floor(chunked.length * 0.97),
    );
    expect(big.response).toMatch(/^HTTP\/1\.1 413 /);
    expect(big.response.toLowerCase()).toContain("connection: close");
    expect(big).toMatchObject({ closed: true, reset: false });
  });

  it("keeps the connection alive when the body was read", async () => {
    const body = JSON.stringify({ message: "keep me alive" });
    const ok = await raw(
      `POST /api/feedback HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    expect(ok.response).toMatch(/^HTTP\/1\.1 202 /);
    expect(ok.response.toLowerCase()).not.toContain("connection: close");
    expect(ok.closed).toBe(false);
  });
});
