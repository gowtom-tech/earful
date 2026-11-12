/**
 * What happens to attachments between validation and storage: the configured sanitizers, then the
 * scanner. Files that fail either are withheld (neither stored nor forwarded); the report is kept.
 * The structural sanitizer itself runs during validation (validate.ts), because what it finds is
 * the visitor's to fix.
 */
import type { Limits } from "./rules.js";
import { sniffFile } from "./sniff.js";
import type { AcceptedFile, AttachmentOptions, Logger, ScanVerdict } from "./types.js";
import type { FilePolicy } from "./validate.js";

/** How many files were withheld, by reason. */
export interface Withheld {
  scan: number;
  sanitize: number;
}

/** @internal */
export interface AttachmentPipeline {
  readonly policy: FilePolicy;
  process(files: readonly AcceptedFile[], reportId: string): Promise<{ kept: AcceptedFile[]; withheld: Withheld }>;
}

/** The startup errors for each dangerous setting: what it turns off, and what that risks. */
export const DANGER_WARNINGS = {
  dangerouslyKeepOriginalFiles:
    "earful: DANGER dangerouslyKeepOriginalFiles is on. Attachments are stored and forwarded exactly as uploaded: EXIF and GPS location, XMP, comments and any payload appended after the picture (polyglots) reach your storage, your chat and everyone who opens them. See docs/attachment-security.md.",
  dangerouslySkipDimensionLimits:
    "earful: DANGER dangerouslySkipDimensionLimits is on. Pictures and videos declaring huge dimensions or thousands of frames are accepted, so a few kilobytes can make whatever decodes them (thumbnailers, chat clients, browsers) run out of memory. See docs/attachment-security.md.",
  dangerouslyFailOpenOnScanError:
    "earful: DANGER dangerouslyFailOpenOnScanError is on. When the virus scanner fails or times out, files are stored and forwarded unscanned. See docs/attachment-security.md.",
  dangerouslyAllowMetadataTracks:
    "earful: DANGER dangerouslyAllowMetadataTracks is on. The samples of video timed-metadata tracks (GoPro GPMF, Android camm, QuickTime mebx) are kept instead of zeroed, so the GPS positions and sensor readings in them reach your storage and your chat. See docs/attachment-security.md.",
} as const;

/** Refuses settings that contradict each other, and logs an error for each dangerous one. */
export function createAttachmentPipeline(options: AttachmentOptions = {}, limits: Readonly<Limits>, logger: Logger): AttachmentPipeline {
  const sanitizers = options.sanitizers ?? [];
  const scanner = options.scanner;
  if (options.dangerouslyKeepOriginalFiles && sanitizers.length > 0) {
    throw new Error(
      "earful: dangerouslyKeepOriginalFiles keeps files as uploaded, so the configured sanitizers would never run. Remove one of them.",
    );
  }
  if (options.dangerouslySkipDimensionLimits && sanitizers.length > 0) {
    throw new Error(
      "earful: sanitizers decode files, and the dimension limits are what protect the decoder from decompression bombs. Remove dangerouslySkipDimensionLimits or the sanitizers.",
    );
  }
  if (options.dangerouslyFailOpenOnScanError && !scanner) {
    throw new Error("earful: dangerouslyFailOpenOnScanError needs a scanner; none is configured.");
  }
  const error = (message: string, data?: Record<string, unknown>) => (logger.error ?? logger.warn).call(logger, message, data);
  for (const key of Object.keys(DANGER_WARNINGS) as (keyof typeof DANGER_WARNINGS)[]) {
    if (options[key]) error(DANGER_WARNINGS[key]);
  }
  const timeoutMs = options.scanTimeoutMs ?? 30_000;

  const scan = async (file: AcceptedFile): Promise<ScanVerdict> => {
    if (!scanner) return { status: "clean" };
    try {
      return await scanner.scan(file, AbortSignal.timeout(timeoutMs));
    } catch (e) {
      return { status: "error", reason: String(e) };
    }
  };

  return {
    policy: {
      allowVideo: options.allowVideo ?? true,
      dangerouslyKeepOriginalFiles: options.dangerouslyKeepOriginalFiles ?? false,
      dangerouslySkipDimensionLimits: options.dangerouslySkipDimensionLimits ?? false,
      dangerouslyAllowMetadataTracks: options.dangerouslyAllowMetadataTracks ?? false,
    },

    async process(files, reportId) {
      const kept: AcceptedFile[] = [];
      const withheld: Withheld = { scan: 0, sanitize: 0 };
      for (const original of files) {
        const file = await sanitizeFile(original, sanitizers, !!options.dangerouslyKeepOriginalFiles, limits, error);
        if (!file) {
          withheld.sanitize++;
          continue;
        }
        const verdict = await scan(file);
        if (verdict.status === "infected") {
          error(`earful: scanner "${scanner?.name}" found ${verdict.signature ?? "malware"}; withholding the file`, {
            reportId,
            index: file.index,
          });
          withheld.scan++;
          continue;
        }
        const keep = handleScanResult(verdict, file, reportId, options.dangerouslyFailOpenOnScanError, error);
        if (!keep) {
          withheld.scan++;
          continue;
        }
        kept.push(file);
      }
      return { kept, withheld };
    },
  };
}

const files = (n: number) => (n === 1 ? "1 file" : `${n} files`);

async function sanitizeFile(
  original: AcceptedFile,
  sanitizers: AttachmentOptions["sanitizers"],
  dangerouslyKeepOriginalFiles: boolean,
  limits: Readonly<Limits>,
  error: (message: string, data?: Record<string, unknown>) => void,
): Promise<AcceptedFile | null> {
  if (dangerouslyKeepOriginalFiles || !sanitizers) return original;

  let file: AcceptedFile | null = original;
  for (const sanitizer of sanitizers) {
    try {
      const out: AcceptedFile = await sanitizer.sanitize(file, { limits });
      if (sniffFile(out.bytes) !== original.kind)
        throw new Error(`returned a ${sniffFile(out.bytes) ?? "unknown"} file for a ${original.kind}`);
      file = { ...original, bytes: out.bytes };
    } catch (e) {
      error(`earful: sanitizer "${sanitizer.name}" failed; withholding the file`, {
        index: original.index,
        error: String(e),
      });
      return null;
    }
  }
  return file;
}

function handleScanResult(
  verdict: ScanVerdict,
  file: AcceptedFile,
  reportId: string,
  failOpen: boolean | undefined,
  error: (message: string, data?: Record<string, unknown>) => void,
): boolean {
  if (verdict.status === "error") {
    if (!failOpen) {
      error(`earful: scan failed; withholding the file`, { reportId, index: file.index, reason: verdict.reason });
      return false;
    }
    error(`earful: scan failed; keeping the file unscanned (dangerouslyFailOpenOnScanError)`, {
      reportId,
      index: file.index,
      reason: verdict.reason,
    });
  }
  return true;
}

/** "1 file withheld (failed scan)", or null when nothing was withheld. */
export function withheldNote(withheld: Withheld): string | null {
  const parts: string[] = [];
  if (withheld.scan) parts.push(`${files(withheld.scan)} withheld (failed scan)`);
  if (withheld.sanitize) parts.push(`${files(withheld.sanitize)} withheld (could not be sanitized)`);
  return parts.length ? parts.join("; ") : null;
}
