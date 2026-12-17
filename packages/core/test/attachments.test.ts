import { corpus, ZIP } from "@earful-dev/test-support/corpus";
import { describe, expect, it } from "vitest";
import { DANGER_WARNINGS } from "../src/attachments.js";
import { inlineDispatcher } from "../src/dispatch.js";
import { DEFAULT_LIMITS } from "../src/rules.js";
import { createFeedbackService, type FeedbackServiceOptions } from "../src/service.js";
import { FixedScanner, MemoryFeedbackStore, MemoryFileStore, RecordingNotifier, sampleFile, silentLogger } from "../src/testing.js";
import type { AcceptedFile, FileSanitizer, Logger } from "../src/types.js";
import { validateFiles } from "../src/validate.js";

const ID = "3f2b8c1d-0000-4000-8000-000000000001";
const caseInput = (name: string) => {
  const c = corpus().find((x) => x.name === name);
  if (!c) throw new Error(name);
  return c.input;
};

function recordingLogger() {
  const lines: { level: string; message: string }[] = [];
  const logger: Required<Logger> = {
    info: (message) => lines.push({ level: "info", message }),
    warn: (message) => lines.push({ level: "warn", message }),
    error: (message) => lines.push({ level: "error", message }),
  };
  return { lines, logger };
}

function setup(overrides: Partial<FeedbackServiceOptions> = {}) {
  const store = new MemoryFeedbackStore();
  const files = new MemoryFileStore();
  const notifier = new RecordingNotifier();
  const service = createFeedbackService({
    store,
    files,
    notifiers: [notifier],
    dispatcher: inlineDispatcher,
    logger: silentLogger,
    newId: () => ID,
    ...overrides,
  });
  return { store, files, notifier, service };
}

describe("validation runs the structural sanitizer", () => {
  it("stores the sanitized bytes, not the uploaded ones", async () => {
    const { files, notifier, service } = setup();
    const gps = caseInput("jpeg-exif-gps");
    const polyglot = caseInput("png-appended-zip");
    await service.submit({ message: "x", files: [gps, polyglot] });
    const stored = [...files.files.values()];
    expect(stored[0]?.bytes.length).toBeLessThan(gps.length);
    expect(Buffer.from(stored[0]?.bytes ?? []).toString("latin1")).not.toContain("Phone");
    expect(stored[1]?.bytes.length).toBe(polyglot.length - ZIP.length);
    expect(notifier.notifications[0]?.files.map((f) => f.bytes.length)).toEqual(stored.map((f) => f.bytes.length));
  });

  it("refuses damaged files and header bombs, keyed by position", () => {
    const { errors } = validateFiles(
      [sampleFile("png"), caseInput("png-truncated"), caseInput("gif-header-bomb"), caseInput("gif-too-many-frames")],
      { ...DEFAULT_LIMITS, maxFiles: 4 },
    );
    expect(errors).toEqual({
      "files[1]": ["That file is damaged or incomplete."],
      "files[2]": ["Pictures and videos can be up to 10000 pixels on a side and 40 megapixels."],
      "files[3]": ["Animations can have up to 1000 frames."],
    });
  });

  it("refuses videos when allowVideo is false", () => {
    expect(validateFiles([sampleFile("png"), sampleFile("webm")], undefined, undefined, { allowVideo: false }).errors).toEqual({
      "files[1]": ["Only pictures (PNG, JPEG, WebP, GIF) can be attached."],
    });
  });

  it("keeps the original bytes with dangerouslyKeepOriginalFiles, still refusing bombs", () => {
    const polyglot = caseInput("png-appended-zip");
    expect(validateFiles([polyglot], undefined, undefined, { dangerouslyKeepOriginalFiles: true }).accepted[0]?.bytes).toBe(polyglot);
    expect(
      validateFiles([caseInput("png-header-bomb")], undefined, undefined, { dangerouslyKeepOriginalFiles: true }).errors,
    ).toHaveProperty("files[0]");
  });

  it("accepts header bombs with dangerouslySkipDimensionLimits", () => {
    expect(validateFiles([caseInput("png-header-bomb")], undefined, undefined, { dangerouslySkipDimensionLimits: true }).errors).toEqual(
      {},
    );
  });
});

describe("sanitizers", () => {
  const reverse: FileSanitizer = {
    name: "tag",
    async sanitize(file) {
      return { ...file, bytes: Uint8Array.from([...file.bytes]) };
    },
  };

  it("run in order after the structural sanitizer and get the limits", async () => {
    const seen: string[] = [];
    const tracking = (name: string): FileSanitizer => ({
      name,
      async sanitize(file, { limits }) {
        seen.push(`${name}:${file.index}:${limits.maxPixels}`);
        return file;
      },
    });
    const { files, service } = setup({ attachments: { sanitizers: [tracking("a"), reverse, tracking("b")] }, limits: { maxPixels: 1234 } });
    await service.submit({ message: "x", files: [sampleFile("png"), sampleFile("gif")] });
    expect(seen).toEqual(["a:0:1234", "b:0:1234", "a:1:1234", "b:1:1234"]);
    expect(files.files.size).toBe(2);
  });

  it("a failing sanitizer withholds that file only; the report is kept and says so", async () => {
    const failing: FileSanitizer = {
      name: "broken",
      async sanitize(file: AcceptedFile) {
        if (file.kind === "gif") throw new Error("cannot decode");
        return file;
      },
    };
    const { lines, logger } = recordingLogger();
    const { store, files, notifier, service } = setup({ attachments: { sanitizers: [failing] }, logger });
    expect((await service.submit({ message: "x", files: [sampleFile("png"), sampleFile("gif")] })).ok).toBe(true);
    expect(store.reports.get(ID)?.files.map((f) => f.key)).toEqual([`${ID}/1.png`]);
    expect(files.files.size).toBe(1);
    expect(notifier.notifications[0]?.files.map((f) => f.name)).toEqual(["1.png"]);
    expect(notifier.notifications[0]?.filesNote).toBe("1 picture; 1 file withheld (could not be sanitized)");
    expect(lines.filter((l) => l.level === "error").map((l) => l.message)).toEqual([
      'earful: sanitizer "broken" failed; withholding the file',
    ]);
  });

  it("a sanitizer returning another kind of file withholds it", async () => {
    const swap: FileSanitizer = { name: "swap", sanitize: async (file) => ({ ...file, bytes: sampleFile("gif") }) };
    const { notifier, service } = setup({ attachments: { sanitizers: [swap] } });
    await service.submit({ message: "x", files: [sampleFile("png")] });
    expect(notifier.notifications[0]?.filesNote).toBe("1 file withheld (could not be sanitized)");
  });
});

describe("scanner (fail closed)", () => {
  it("scans what will be stored", async () => {
    const scanner = new FixedScanner({ status: "clean" });
    const { files, service } = setup({ attachments: { scanner } });
    await service.submit({ message: "x", files: [caseInput("png-appended-zip")] });
    expect(scanner.scanned[0]?.bytes.length).toBe(caseInput("png-appended-zip").length - ZIP.length);
    expect(files.files.size).toBe(1);
  });

  it.each([
    ["infected", { status: "infected", signature: "Eicar-Test-Signature" } as const],
    ["an error", { status: "error", reason: "clamd down" } as const],
    ["a throw", new Error("ECONNREFUSED")],
  ])("on %s: not stored, not forwarded, the report is kept and the ping says so", async (_, verdict) => {
    const { lines, logger } = recordingLogger();
    const { store, files, notifier, service } = setup({ attachments: { scanner: new FixedScanner(verdict) }, logger });
    expect((await service.submit({ message: "look", files: [sampleFile("png")] })).ok).toBe(true);
    expect(store.reports.get(ID)?.message).toBe("look");
    expect(store.reports.get(ID)?.files).toEqual([]);
    expect(files.files.size).toBe(0);
    expect(notifier.notifications[0]?.files).toEqual([]);
    expect(notifier.notifications[0]?.filesNote).toBe("1 file withheld (failed scan)");
    expect(lines.some((l) => l.level === "error")).toBe(true);
  });

  it("with dangerouslyFailOpenOnScanError a scan error keeps the file, but infected is still withheld", async () => {
    const open = setup({ attachments: { scanner: new FixedScanner(new Error("timeout")), dangerouslyFailOpenOnScanError: true } });
    await open.service.submit({ message: "x", files: [sampleFile("png")] });
    expect(open.files.files.size).toBe(1);
    expect(open.notifier.notifications[0]?.filesNote).toBe("1 picture");

    const infected = setup({ attachments: { scanner: new FixedScanner({ status: "infected" }), dangerouslyFailOpenOnScanError: true } });
    await infected.service.submit({ message: "x", files: [sampleFile("png"), sampleFile("png")] });
    expect(infected.files.files.size).toBe(0);
    expect(infected.notifier.notifications[0]?.filesNote).toBe("2 files withheld (failed scan)");
  });
});

describe("dangerous settings", () => {
  it.each(Object.keys(DANGER_WARNINGS) as (keyof typeof DANGER_WARNINGS)[])("%s logs an error at startup naming the risk", (key) => {
    const { lines, logger } = recordingLogger();
    const attachments =
      key === "dangerouslyFailOpenOnScanError" ? { [key]: true, scanner: new FixedScanner({ status: "clean" }) } : { [key]: true };
    setup({ attachments, logger });
    const errors = lines.filter((l) => l.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain(`DANGER ${key}`);
    expect(errors[0]?.message).toContain("docs/attachment-security.md");
  });

  it("logs nothing at error level by default", () => {
    const { lines, logger } = recordingLogger();
    setup({ logger });
    expect(lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("falls back to warn for loggers without error", () => {
    const warnings: string[] = [];
    setup({ attachments: { dangerouslyKeepOriginalFiles: true }, logger: { info() {}, warn: (m) => warnings.push(m) } });
    expect(warnings.some((w) => w.includes("DANGER dangerouslyKeepOriginalFiles"))).toBe(true);
  });

  const noop: FileSanitizer = { name: "noop", sanitize: async (f) => f };
  it.each([
    [{ dangerouslyKeepOriginalFiles: true, sanitizers: [noop] }, /would never run/],
    [{ dangerouslySkipDimensionLimits: true, sanitizers: [noop] }, /decompression bombs/],
    [{ dangerouslyFailOpenOnScanError: true }, /needs a scanner/],
  ])("refuses combinations that make no sense (%#)", (attachments, message) => {
    expect(() => setup({ attachments })).toThrow(message);
  });
});
