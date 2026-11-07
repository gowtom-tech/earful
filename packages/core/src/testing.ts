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
  FileStore,
  ListOptions,
  Notifier,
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

/** Logs nothing; for tests that check failure paths. */
export const silentLogger = { info() {}, warn() {} };

/** The smallest valid headers of each accepted kind, padded to `size` bytes. */
export function sampleFile(kind: "png" | "jpeg" | "gif" | "webp" | "webm" | "mp4", size = 64): Uint8Array {
  const heads: Record<typeof kind, number[]> = {
    png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    jpeg: [0xff, 0xd8, 0xff, 0xe0],
    gif: [...new TextEncoder().encode("GIF89a")],
    webp: [...new TextEncoder().encode("RIFF"), 0, 0, 0, 0, ...new TextEncoder().encode("WEBPVP8 ")],
    webm: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, ...new TextEncoder().encode("webm")],
    mp4: [0, 0, 0, 0x20, ...new TextEncoder().encode("ftypisom"), 0, 0, 2, 0],
  };
  const head = heads[kind];
  const bytes = new Uint8Array(Math.max(size, head.length));
  bytes.set(head);
  return bytes;
}
