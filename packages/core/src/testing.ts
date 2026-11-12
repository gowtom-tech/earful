/**
 * In-memory adapters for tests and local development. Not for production: everything is lost on
 * restart.
 */
import { anonymizeEventJson, type StatusChange } from "./events.js";
import { toIdPrefix } from "./format.js";
import { isOpenStatus } from "./statuses.js";
import type {
  AcceptedFile,
  ClaimedDelivery,
  EventPublisher,
  FeedbackNotification,
  FeedbackReport,
  FeedbackStatus,
  FileScanner,
  FileStore,
  ListOptions,
  Notifier,
  OutboxEntry,
  OutboxEvent,
  OutboxStats,
  OutboxStore,
  RedriveFilter,
  ScanVerdict,
  StoredFile,
} from "./types.js";

/** A delivery in the memory outbox. @experimental */
export interface MemoryDelivery extends OutboxEntry {
  state: "pending" | "delivered" | "dead";
  attempts: number;
  nextAttemptAt: Date;
  lockedUntil: Date;
  /** The token of the claim holding it, or null. */
  lease: string | null;
  deliveredAt: Date | null;
  deadAt: Date | null;
  lastError: string | null;
}

/** Reports, and their outbox, in memory. Implements every store capability, the outbox included. */
export class MemoryFeedbackStore implements OutboxStore {
  readonly reports = new Map<string, FeedbackReport>();
  /** Every delivery, by `${eventId} ${publisher}`. @experimental */
  readonly outbox = new Map<string, MemoryDelivery>();
  private readonly statusChanges = new Map<string, number>();

  async save(report: FeedbackReport): Promise<void> {
    if (this.reports.has(report.id)) throw new Error(`A report with id ${report.id} already exists.`);
    this.reports.set(report.id, structuredClone(report));
  }

  /** @experimental */
  async saveWithEvents(report: FeedbackReport, entries: readonly OutboxEntry[]): Promise<void> {
    await this.save(report);
    for (const entry of entries) this.addDelivery(entry);
  }

  /** @experimental */
  async setStatusWithEvents(
    id: string,
    status: FeedbackStatus,
    resolution: string | null,
    entries: (change: StatusChange) => readonly OutboxEntry[],
  ): Promise<boolean> {
    const report = this.reports.get(id);
    if (!report) return false;
    const previousStatus = report.status;
    const sequence = (this.statusChanges.get(id) ?? 0) + 1;
    const changedAt = new Date();
    const written = entries({ reportId: id, previousStatus, status, resolution, changedAt, sequence });
    report.status = status;
    report.resolution = resolution;
    report.resolvedAt = isOpenStatus(status) ? null : changedAt;
    if (written.length > 0) {
      this.statusChanges.set(id, sequence);
      for (const entry of written) this.addDelivery(entry);
    }
    return true;
  }

  private addDelivery(entry: OutboxEntry) {
    const key = `${entry.eventId} ${entry.publisher}`;
    if (this.outbox.has(key)) throw new Error(`Delivery ${key} already exists.`);
    this.outbox.set(key, {
      ...entry,
      state: "pending",
      attempts: 0,
      nextAttemptAt: entry.createdAt,
      lockedUntil: new Date(0),
      lease: null,
      deliveredAt: null,
      deadAt: null,
      lastError: null,
    });
  }

  /** @experimental */
  async claimPending(publisher: string, limit: number, now: Date, leaseMs: number): Promise<ClaimedDelivery[]> {
    const due = [...this.outbox.values()]
      .filter((d) => d.publisher === publisher && d.state === "pending" && d.nextAttemptAt <= now && d.lockedUntil <= now)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, limit);
    const lease = crypto.randomUUID();
    return due.map((d) => {
      d.attempts += 1;
      d.lockedUntil = new Date(now.getTime() + leaseMs);
      d.lease = lease;
      const { eventId, publisher: p, type, reportId, payload, createdAt, attempts } = d;
      return { eventId, publisher: p, type, reportId, payload, createdAt, attempts, lease };
    });
  }

  /** The delivery, if it is still pending under `lease`. */
  private leased(eventId: string, publisher: string, lease: string): MemoryDelivery | undefined {
    const d = this.outbox.get(`${eventId} ${publisher}`);
    return d?.state === "pending" && d.lease === lease ? d : undefined;
  }

  /** @experimental */
  async markDelivered(eventId: string, publisher: string, lease: string, at: Date): Promise<boolean> {
    const d = this.leased(eventId, publisher, lease);
    if (!d) return false;
    Object.assign(d, { state: "delivered", deliveredAt: at, lockedUntil: new Date(0), lease: null, lastError: null });
    return true;
  }

  /** @experimental */
  async markFailed(eventId: string, publisher: string, lease: string, error: string, nextAttemptAt: Date): Promise<boolean> {
    const d = this.leased(eventId, publisher, lease);
    if (!d) return false;
    Object.assign(d, { nextAttemptAt, lockedUntil: new Date(0), lease: null, lastError: error });
    return true;
  }

  /** @experimental */
  async markDead(eventId: string, publisher: string, lease: string, error: string, at: Date): Promise<boolean> {
    const d = this.leased(eventId, publisher, lease);
    if (!d) return false;
    Object.assign(d, { state: "dead", deadAt: at, lockedUntil: new Date(0), lease: null, lastError: error });
    return true;
  }

  /** @experimental */
  async release(eventId: string, publisher: string, lease: string): Promise<boolean> {
    const d = this.leased(eventId, publisher, lease);
    if (!d) return false;
    Object.assign(d, { attempts: d.attempts - 1, lockedUntil: new Date(0), lease: null });
    return true;
  }

  /** @experimental */
  async redrive(filter: RedriveFilter, now: Date): Promise<number> {
    let count = 0;
    for (const d of this.outbox.values()) {
      if (d.state !== "dead") continue;
      if (filter.publisher !== undefined && d.publisher !== filter.publisher) continue;
      if (filter.eventId !== undefined && d.eventId !== filter.eventId) continue;
      Object.assign(d, { state: "pending", attempts: 0, nextAttemptAt: now, lockedUntil: new Date(0), deadAt: null });
      count += 1;
    }
    return count;
  }

  /** @experimental */
  async purgeDelivered(before: Date): Promise<number> {
    let count = 0;
    for (const [key, d] of this.outbox) {
      if (d.state !== "delivered" || d.deliveredAt === null || d.deliveredAt >= before) continue;
      this.outbox.delete(key);
      count += 1;
    }
    return count;
  }

  /** @experimental */
  async outboxStats(publisher: string): Promise<OutboxStats> {
    const mine = [...this.outbox.values()].filter((d) => d.publisher === publisher);
    const pending = mine.filter((d) => d.state === "pending");
    const oldest = pending.reduce<Date | null>((min, d) => (min === null || d.createdAt < min ? d.createdAt : min), null);
    return { pending: pending.length, dead: mine.filter((d) => d.state === "dead").length, oldestPendingAt: oldest };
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
    return this.setStatusWithEvents(id, status, resolution, () => []);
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
      for (const d of this.outbox.values()) if (d.reportId === report.id) d.payload = anonymizeEventJson(d.payload);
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

/**
 * Remembers every event it is given, and can be made to fail: `down = true` throws, like a
 * target that is unreachable. @experimental
 */
export class RecordingPublisher implements EventPublisher {
  readonly events: OutboxEvent[] = [];
  down = false;

  constructor(
    readonly name = "recording",
    readonly includeContactEmail = false,
  ) {}

  async publish(event: OutboxEvent): Promise<void> {
    if (this.down) throw new Error(`${this.name} is down`);
    this.events.push(event);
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
export const SAMPLE_MIN_SIZE = { png: 57, jpeg: 45, gif: 26, webp: 30, webm: 61, mp4: 339 } as const;

/**
 * A structurally valid file of `kind`, exactly `size` bytes long (by default 64, or the kind's
 * minimum when larger), with nothing the sanitizer would change: a 1x1 picture or video whose
 * padding sits inside its pixel data. Not decodable; for tests of everything except decoding.
 * contract/suite/files.mjs and the .NET `SampleFiles` build the same bytes.
 */
export function sampleFile(kind: keyof typeof SAMPLE_MIN_SIZE, size: number = Math.max(64, SAMPLE_MIN_SIZE[kind])): Uint8Array {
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
      out.set([0xae, 0x42, 0x60, 0x82], size - 4);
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
      // EBML header, Segment, Tracks with one 1x1 video track (number 1, V_VP8), then a zeroed Void as padding.
      out.set([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]);
      ascii("webm", 8);
      out.set([0x18, 0x53, 0x80, 0x67, 0x01], 12);
      view.setUint32(20, size - 24);
      out.set(
        [
          0x16, 0x54, 0xae, 0x6b, 0x97, 0xae, 0x95, 0xd7, 0x81, 0x01, 0x83, 0x81, 0x01, 0x86, 0x85, 0x56, 0x5f, 0x56, 0x50, 0x38, 0xe0,
          0x86, 0xb0, 0x81, 0x01, 0xba, 0x81, 0x01,
        ],
        24,
      );
      out[52] = 0xec;
      out[53] = 0x01;
      view.setUint32(57, size - 61);
      break;
    }
    case "mp4": {
      // ftyp, moov > trak (tkhd 1x1, mdia > hdlr vide, minf > stbl > stsd avc1 1x1 with an avcC
      // holding a 16x16 SPS, stco -> mdat), then an mdat of zeros: it holds no samples, and a
      // sanitizer zeroes the bytes no sample covers.
      const box = (at: number, length: number, type: string) => {
        view.setUint32(at, length);
        ascii(type, at + 4);
      };
      box(0, 20, "ftyp");
      ascii("isom", 8);
      view.setUint32(12, 0x200);
      ascii("isom", 16);
      box(20, 310, "moov");
      box(28, 302, "trak");
      box(36, 92, "tkhd");
      out[47] = 3; // flags: enabled, in movie
      for (const [at, v] of [
        [84, 0x10000],
        [100, 0x10000],
        [116, 0x40000000],
        [120, 0x10000],
        [124, 0x10000],
      ] as const)
        view.setUint32(at, v);
      box(128, 202, "mdia");
      box(136, 33, "hdlr");
      ascii("vide", 152);
      box(169, 161, "minf");
      box(177, 153, "stbl");
      box(185, 125, "stsd");
      view.setUint32(197, 1);
      box(201, 109, "avc1");
      // data reference index, width, height, frame count, depth, pre_defined
      for (const [at, v] of [
        [215, 1],
        [233, 1],
        [235, 1],
        [249, 1],
        [283, 0x18],
        [285, 0xffff],
      ] as const)
        view.setUint16(at, v);
      view.setUint32(237, 0x480000);
      view.setUint32(241, 0x480000);
      // avcC: version 1, baseline level 5.2, 4-byte NAL lengths, one SPS (16x16), no PPS.
      box(287, 23, "avcC");
      out.set([1, 0x42, 0xc0, 0x34, 0xff, 0xe1, 0, 6, 0x67, 0x42, 0xc0, 0x34, 0xda, 0x79, 0], 295);
      box(310, 20, "stco");
      view.setUint32(322, 1);
      view.setUint32(326, 338);
      box(330, size - 330, "mdat");
      break;
    }
  }
  return out;
}
