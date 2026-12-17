import { createFeedbackService, inlineDispatcher } from "@earful-dev/core";
import { MemoryFeedbackStore, MemoryFileStore, RecordingNotifier, sampleFile, silentLogger } from "@earful-dev/core/testing";
import { services } from "@earful-dev/test-support";
import { describe, expect, it } from "vitest";
import { ClamAvScanner } from "../src/index.js";

// The EICAR anti-virus test file: harmless, and detected by every scanner on purpose.
const EICAR = new TextEncoder().encode(String.raw`X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*`);
const scanner = new ClamAvScanner({ host: services.clamavHost, port: services.clamavPort, timeoutMs: 20_000 });

describe("ClamAvScanner against clamd", () => {
  it("answers PING", async () => {
    expect(await scanner.ping()).toBe(true);
  });

  it("finds EICAR", async () => {
    const verdict = await scanner.scan({ bytes: EICAR });
    expect(verdict.status).toBe("infected");
    expect(verdict.status === "infected" && verdict.signature).toMatch(/eicar/i);
  });

  it("passes a clean picture", async () => {
    expect(await scanner.scan({ bytes: sampleFile("png", 70_000) })).toEqual({ status: "clean" });
  });

  it("withholds files fail-closed when clamd cannot be reached, keeping the report", async () => {
    const store = new MemoryFeedbackStore();
    const files = new MemoryFileStore();
    const notifier = new RecordingNotifier();
    const service = createFeedbackService({
      store,
      files,
      notifiers: [notifier],
      dispatcher: inlineDispatcher,
      logger: silentLogger,
      attachments: { scanner: new ClamAvScanner({ host: services.clamavHost, port: 1, timeoutMs: 2000 }) },
    });
    const result = await service.submit({ message: "x", files: [sampleFile("png")] });
    expect(result.ok).toBe(true);
    expect(files.files.size).toBe(0);
    expect(notifier.notifications[0]?.filesNote).toBe("1 file withheld (failed scan)");
  });

  it("stores clean files through the service with the real scanner", async () => {
    const files = new MemoryFileStore();
    const service = createFeedbackService({ store: new MemoryFeedbackStore(), files, logger: silentLogger, attachments: { scanner } });
    await service.submit({ message: "x", files: [sampleFile("jpeg", 5000)] });
    expect(files.files.size).toBe(1);
  });
});
