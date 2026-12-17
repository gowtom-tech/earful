import { connect, type Socket } from "node:net";
import type { AcceptedFile, FileScanner, ScanVerdict } from "@earful-dev/core";

/** Where clamd listens, and how long to wait for it. */
export interface ClamAvScannerOptions {
  /** clamd's host. Default "127.0.0.1". */
  host?: string;
  /** clamd's TCP port. Default 3310. */
  port?: number;
  /** Time limit for one scan, connecting included, in milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** Bytes per INSTREAM chunk. Default 64 KiB. */
  chunkSize?: number;
}

/**
 * clamd's answer to one INSTREAM, as a verdict: "stream: OK" is clean, "stream: <name> FOUND" is
 * infected, anything else (size limit exceeded, "... ERROR", garbage) is an error.
 */
export function parseClamdReply(reply: string): ScanVerdict {
  const text = reply.replace(/\0+$/, "").trim();
  if (/^(stream|\d+): OK$/.test(text)) return { status: "clean" };
  const found = /^(?:stream|\d+): (.+) FOUND$/.exec(text);
  if (found) return { status: "infected", signature: found[1] };
  return { status: "error", reason: text || "empty reply from clamd" };
}

/**
 * Scans attachments with ClamAV's clamd, streaming each file over TCP (`zINSTREAM`); nothing is
 * written to disk. Pair it with Earful's fail-closed default: an infected file, an unreachable
 * clamd or a timeout all withhold the file.
 *
 * Run clamd next to your app (the `clamav/clamav-debian` image listens on 3310) and keep its
 * signatures updated (freshclam runs in that image).
 *
 * @experimental
 */
export class ClamAvScanner implements FileScanner {
  readonly name = "clamav";
  readonly #host: string;
  readonly #port: number;
  readonly #timeoutMs: number;
  readonly #chunkSize: number;

  constructor(options: ClamAvScannerOptions = {}) {
    this.#host = options.host ?? "127.0.0.1";
    this.#port = options.port ?? 3310;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#chunkSize = options.chunkSize ?? 64 * 1024;
  }

  /** Scans one file. Never throws: problems are `{ status: "error" }`. */
  async scan(file: Pick<AcceptedFile, "bytes">, signal?: AbortSignal): Promise<ScanVerdict> {
    try {
      const reply = await this.#exchange((socket) => {
        socket.write("zINSTREAM\0");
        for (let at = 0; at < file.bytes.length; at += this.#chunkSize) {
          const chunk = file.bytes.subarray(at, at + this.#chunkSize);
          const length = Buffer.alloc(4);
          length.writeUInt32BE(chunk.length);
          socket.write(length);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4)); // a zero-length chunk ends the stream
      }, signal);
      return parseClamdReply(reply);
    } catch (error) {
      return { status: "error", reason: String(error) };
    }
  }

  /** Whether clamd answers PING, for health checks. */
  async ping(signal?: AbortSignal): Promise<boolean> {
    try {
      return (await this.#exchange((socket) => socket.write("zPING\0"), signal)).replace(/\0+$/, "") === "PONG";
    } catch {
      return false;
    }
  }

  /** Connects, sends, and resolves with everything clamd says up to its terminating NUL. */
  #exchange(send: (socket: Socket) => void, signal?: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let settled = false;
      const socket = connect({ host: this.#host, port: this.#port });
      const finish = (error: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
        if (error) reject(error);
        else resolve(Buffer.concat(chunks).toString("utf8"));
      };
      const onAbort = () => finish(new Error("clamd scan aborted"));
      const timer = setTimeout(() => finish(new Error(`clamd did not answer within ${this.#timeoutMs} ms`)), this.#timeoutMs);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.once("connect", () => send(socket));
      socket.on("data", (data: Buffer) => {
        chunks.push(data);
        if (data.includes(0)) finish(null);
      });
      socket.once("end", () => finish(chunks.length ? null : new Error("clamd closed the connection without answering")));
      socket.once("error", (error) => finish(error));
    });
  }
}
