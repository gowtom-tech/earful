import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ClamAvScanner, parseClamdReply } from "../src/index.js";

describe("parseClamdReply", () => {
  it.each([
    ["stream: OK\0", { status: "clean" }],
    ["stream: Win.Test.EICAR_HDB-1 FOUND\0", { status: "infected", signature: "Win.Test.EICAR_HDB-1" }],
    ["1: Eicar-Signature FOUND", { status: "infected", signature: "Eicar-Signature" }],
    ["INSTREAM size limit exceeded. ERROR\0", { status: "error", reason: "INSTREAM size limit exceeded. ERROR" }],
    ["", { status: "error", reason: "empty reply from clamd" }],
  ])("%j", (reply, verdict) => {
    expect(parseClamdReply(reply)).toEqual(verdict);
  });
});

/** A fake clamd that records the INSTREAM it receives and answers `reply` (or never answers). */
function fakeClamd(reply: string | null) {
  const received: Buffer[] = [];
  const server: Server = createServer((socket) => {
    socket.on("data", (data) => {
      received.push(data);
      const all = Buffer.concat(received);
      if (reply !== null && all.length >= 4 && all.subarray(-4).equals(Buffer.alloc(4))) socket.end(reply);
    });
  });
  return {
    server,
    received,
    listen: () => new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port))),
  };
}

let open: Server[] = [];
afterEach(async () => {
  for (const s of open) await new Promise((r) => s.close(r));
  open = [];
});

describe("ClamAvScanner", () => {
  it("streams the file in length-prefixed chunks ending with a zero chunk", async () => {
    const clamd = fakeClamd("stream: OK\0");
    open.push(clamd.server);
    const port = await clamd.listen();
    const bytes = Uint8Array.from({ length: 10 }, (_, i) => i);
    expect(await new ClamAvScanner({ port, chunkSize: 4 }).scan({ bytes })).toEqual({ status: "clean" });
    const sent = Buffer.concat(clamd.received);
    expect(sent.subarray(0, 10).toString()).toBe("zINSTREAM\0");
    expect([...sent.subarray(10)]).toEqual([0, 0, 0, 4, 0, 1, 2, 3, 0, 0, 0, 4, 4, 5, 6, 7, 0, 0, 0, 2, 8, 9, 0, 0, 0, 0]);
  });

  it("reports an unreachable clamd as an error, never throwing", async () => {
    const verdict = await new ClamAvScanner({ port: 1, timeoutMs: 2000 }).scan({ bytes: new Uint8Array(3) });
    expect(verdict.status).toBe("error");
  });

  it("times out", async () => {
    const clamd = fakeClamd(null);
    open.push(clamd.server);
    const port = await clamd.listen();
    expect(await new ClamAvScanner({ port, timeoutMs: 100 }).scan({ bytes: new Uint8Array(3) })).toEqual({
      status: "error",
      reason: "Error: clamd did not answer within 100 ms",
    });
  });

  it("stops when the signal aborts", async () => {
    const clamd = fakeClamd(null);
    open.push(clamd.server);
    const port = await clamd.listen();
    const verdict = await new ClamAvScanner({ port }).scan({ bytes: new Uint8Array(3) }, AbortSignal.timeout(50));
    expect(verdict).toEqual({ status: "error", reason: "Error: clamd scan aborted" });
  });
});
