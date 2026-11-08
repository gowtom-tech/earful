/**
 * In-memory adapters for tests and local development. Not for production: everything is lost on
 * restart.
 */
import { toIdPrefix } from "./format.js";
import type {
  AcceptedFile,
  FeedbackNotification,
  FeedbackReport,
  FeedbackStatus,
  FileScanner,
  FileStore,
  ListOptions,
  Notifier,
  ScanVerdict,
  StoredFile,
  TriageStore,
} from "./types.js";

export class MemoryFeedbackStore implements TriageStore {
  readonly reports = new Map<string, FeedbackReport>();

  async save(report: FeedbackReport): Promise<void> {
    if (this.reports.has(report.id)) throw new Error(`A report with id ${report.id} already exists.`);
    this.reports.set(report.id, structuredClone(report));
  }

  async list(options: ListOptions = {}): Promise<FeedbackReport[]> {
    return [...this.reports.values()]
      .filter((r) => !options.status || r.status === options.status)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, options.limit ?? 50);
  }

  async find(idOrPrefix: string): Promise<FeedbackReport | null> {
    // Copies, like a database read: callers cannot change what is stored.
    const prefix = toIdPrefix(idOrPrefix);
    if (!prefix) return null;
    const matches = [...this.reports.values()].filter((r) => r.id.startsWith(prefix));
    return matches.length === 1 && matches[0] ? structuredClone(matches[0]) : null;
  }

  async setStatus(id: string, status: FeedbackStatus, resolution: string | null = null): Promise<boolean> {
    const report = this.reports.get(id);
    if (!report) return false;
    report.status = status;
    report.resolution = resolution;
    report.resolvedAt = status === "new" ? null : new Date();
    return true;
  }

  async anonymizeReporter(reporterId: string): Promise<{ reports: number; fileKeys: string[] }> {
    let reports = 0;
    const fileKeys: string[] = [];
    for (const report of this.reports.values()) {
      if (report.reporterId !== reporterId) continue;
      reports += 1;
      fileKeys.push(...report.files.map((f) => f.key));
      report.reporterId = null;
      report.contactEmail = null;
      report.userAgent = null;
      report.files = [];
    }
    return { reports, fileKeys };
  }
}

export class MemoryFileStore implements FileStore {
  readonly files = new Map<string, { contentType: string; bytes: Uint8Array }>();

  async save(reportId: string, files: readonly AcceptedFile[]): Promise<StoredFile[]> {
    return files.map((file, i) => {
      const key = `${reportId}/${i + 1}.${file.extension}`;
      this.files.set(key, { contentType: file.contentType, bytes: file.bytes });
      return { key, contentType: file.contentType, size: file.bytes.length };
    });
  }

  async read(key: string): Promise<Uint8Array | null> {
    return this.files.get(key)?.bytes ?? null;
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.files.delete(key);
  }
}

/** Remembers every notification it is given. */
export class RecordingNotifier implements Notifier {
  readonly name = "recording";
  readonly notifications: FeedbackNotification[] = [];

  async notify(notification: FeedbackNotification): Promise<void> {
    this.notifications.push(notification);
  }
}

/** A file store that always fails (to test that reports survive it). */
export class FailingFileStore implements FileStore {
  async save(): Promise<StoredFile[]> {
    throw new Error("file storage is down");
  }
}

/** A notifier that always fails (to test that requests survive it). */
export class FailingNotifier implements Notifier {
  readonly name = "failing";
  async notify(): Promise<void> {
    throw new Error("chat is down");
  }
}

/** A scanner that gives every file the same verdict, or throws when given an Error. */
export class FixedScanner implements FileScanner {
  readonly name = "fixed";
  readonly scanned: AcceptedFile[] = [];
  constructor(private readonly verdict: ScanVerdict | Error) {}
  async scan(file: AcceptedFile): Promise<ScanVerdict> {
    this.scanned.push(file);
    if (this.verdict instanceof Error) throw this.verdict;
    return this.verdict;
  }
}

/** Logs nothing; for tests that check failure paths. */
export const silentLogger = { info() {}, warn() {} };

/** Sizes below which {@link sampleFile} cannot build a structurally valid file of that kind. */
export const SAMPLE_MIN_SIZE = { png: 57, jpeg: 45, gif: 26, webp: 30, webm: 33, mp4: 36 } as const;

/**
 * A structurally valid file of `kind`, exactly `size` bytes long, with nothing the sanitizer would
 * change: a 1x1 picture (or an empty video) whose padding sits inside its pixel data. Not
 * decodable; for tests of everything except decoding. contract/suite/files.mjs and the .NET
 * `SampleFiles` build the same bytes.
 */
export function sampleFile(kind: keyof typeof SAMPLE_MIN_SIZE, size = 64): Uint8Array {
  const min = SAMPLE_MIN_SIZE[kind];
  if (size < min || (kind === "gif" && size === min + 1)) throw new RangeError(`a ${kind} sample needs at least ${min} bytes`);
  if (kind === "webp" && size % 2 === 1) throw new RangeError("a WebP (RIFF) file always has an even length");
  const out = new Uint8Array(size);
  const ascii = (text: string, at: number) => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  const view = new DataView(out.buffer);
  const fill = (from: number, to: number) => {
    for (let i = from; i < to; i++) out[i] = i % 251;
  };
  switch (kind) {
    case "png": {
      out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
      ascii("IHDR", 12);
      out.set([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0], 16);
      view.setUint32(33, size - 57);
      ascii("IDAT", 37);
      fill(41, size - 16);
      ascii("IEND", size - 8);
      break;
    }
    case "jpeg": {
      out.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
      out.set([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00], 20);
      out.set([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00], 33);
      fill(43, size - 2);
      out.set([0xff, 0xd9], size - 2);
      break;
    }
    case "gif": {
      ascii("GIF89a", 0);
      out.set([1, 0, 1, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2], 6);
      let at = 24;
      let left = size - 26;
      while (left > 0) {
        const block = left === 257 ? 255 : Math.min(left, 256);
        out[at] = block - 1;
        fill(at + 1, at + block);
        at += block;
        left -= block;
      }
      out[size - 1] = 0x3b;
      break;
    }
    case "webp": {
      const n = size - 20;
      ascii("RIFF", 0);
      view.setUint32(4, size - 8, true);
      ascii("WEBPVP8 ", 8);
      view.setUint32(16, n, true);
      out.set([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 1, 0, 1, 0], 20);
      fill(30, 20 + n);
      break;
    }
    case "webm": {
      out.set([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]);
      ascii("webm", 8);
      out.set([0x18, 0x53, 0x80, 0x67, 0x01], 12);
      view.setUint32(20, size - 24);
      out[24] = 0xec;
      out[25] = 0x01;
      view.setUint32(29, size - 33);
      break;
    }
    case "mp4": {
      view.setUint32(0, 20);
      ascii("ftypisom", 4);
      view.setUint32(12, 0x200);
      ascii("isom", 16);
      view.setUint32(20, 8);
      ascii("moov", 24);
      view.setUint32(28, size - 28);
      ascii("mdat", 32);
      fill(36, size);
      break;
    }
  }
  return out;
}
