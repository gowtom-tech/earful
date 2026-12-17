/**
 * Mutation fuzzing for the structural sanitizer: takes a valid file (from the crafted corpus or a
 * real picture) and damages it the ways an attacker or a broken uploader would. Bit flips,
 * truncation, length fields overwritten with edge values, and whole chunks, boxes, segments or
 * elements duplicated, swapped or dropped. The .NET tests (StructuralSanitizerFuzzTests) apply the
 * same mutations with their own seeded generator.
 *
 * Runs are time-boxed with a fixed seed in CI. For a longer local run, see CONTRIBUTING.md
 * ("Fuzzing"): EARFUL_FUZZ_RUNS, EARFUL_FUZZ_SECONDS and EARFUL_FUZZ_SEED.
 */
import { DEFAULT_LIMITS, type Limits, sanitizeStructure, sniffFile } from "@earful-dev/core";
import fc from "fast-check";
import type { Kind } from "./corpus.js";

/**
 * Long runs (EARFUL_FUZZ_RUNS above the default) also try the heaviest inputs: 100 000-level nests
 * and 400 KB amplified files. The default run in `pnpm test` keeps to smaller ones, so it stays a
 * few seconds and does not starve the tests around it; targeted tests cover those shapes at full size.
 */
const HEAVY = Number(process.env.EARFUL_FUZZ_RUNS ?? 1500) > 1500;

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Values that break naive length handling: zero, tiny, sign bit, all ones, "almost everything". */
export const EDGE_VALUES = [0, 1, 2, 3, 7, 8, 9, 16, 0xff, 0x100, 0xffff, 0x10000, 0x7fffffff, 0x80000000, 0xfffffff0, 0xffffffff] as const;

export type Mutation =
  | { op: "flip"; at: number; bit: number }
  | { op: "byte"; at: number; value: number }
  | { op: "truncate"; at: number }
  | { op: "write32"; at: number; value: number; little: boolean }
  | { op: "write16"; at: number; value: number; little: boolean }
  | { op: "duplicate"; segment: number; to: number }
  | { op: "swap"; a: number; b: number }
  | { op: "drop"; segment: number }
  | { op: "insert"; at: number; bytes: number[] }
  | { op: "nest"; segment: number; depth: number }
  | { op: "metadataTrack"; sizes: number[]; chunk: number; handler: string }
  | { op: "amplify"; target: number; value: number; field: number };

/** One mutation. Positions are taken modulo the input's length, so they shrink towards the start. */
export const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({ op: fc.constant("flip" as const), at: fc.nat(), bit: fc.integer({ min: 0, max: 7 }) }),
  fc.record({ op: fc.constant("byte" as const), at: fc.nat(), value: fc.constantFrom(0, 0xff, 0x80, 0x01, 0x7f) }),
  fc.record({ op: fc.constant("truncate" as const), at: fc.nat() }),
  fc.record({
    op: fc.constant("write32" as const),
    at: fc.nat(),
    value: fc.oneof(fc.constantFrom(...EDGE_VALUES), fc.nat()),
    little: fc.boolean(),
  }),
  fc.record({ op: fc.constant("write16" as const), at: fc.nat(), value: fc.constantFrom(0, 1, 2, 0x7fff, 0xffff), little: fc.boolean() }),
  fc.record({ op: fc.constant("duplicate" as const), segment: fc.nat(), to: fc.nat() }),
  fc.record({ op: fc.constant("swap" as const), a: fc.nat(), b: fc.nat() }),
  fc.record({ op: fc.constant("drop" as const), segment: fc.nat() }),
  fc.record({
    op: fc.constant("insert" as const),
    at: fc.nat(),
    bytes: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 12 }),
  }),
  fc.record({
    op: fc.constant("amplify" as const),
    target: fc.nat(),
    value: fc.constantFrom(1, 999_999, 1_000_000, 1_000_001, 0x10000000, 0x7fffffff, 0xffffffff),
    field: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    op: fc.constant("metadataTrack" as const),
    sizes: fc.array(fc.integer({ min: 0, max: 40 }), { minLength: 1, maxLength: 4 }),
    chunk: fc.oneof(fc.nat({ max: 4096 }), fc.constantFrom(...EDGE_VALUES)),
    handler: fc.constantFrom("meta", "camm"),
  }),
  fc.record({
    op: fc.constant("nest" as const),
    segment: fc.nat(),
    depth: fc.oneof(fc.integer({ min: 1, max: 24 }), HEAVY ? fc.constantFrom(100, 1000, 20_000, 100_000) : fc.constantFrom(100, 1000)),
  }),
);

// Containers every walker descends into (udta and meta are neutralised, not walked).
/**
 * Appends inside moov a timed-metadata track whose one chunk sits at `chunk` (taken modulo the file
 * length plus 16 when not an edge value) with the given sample sizes: anywhere, so zeroing must check
 * mdat bounds and media overlap.
 */
function withMetadataTrack(b: Uint8Array, sizes: number[], chunk: number, handler: string): Uint8Array {
  const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  const box = (type: string, ...parts: number[][]) => {
    const body = parts.flat();
    return [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
  };
  const at = (EDGE_VALUES as readonly number[]).includes(chunk) ? chunk : chunk % (b.length + 16);
  const trak = box(
    "trak",
    box(
      "mdia",
      box(
        "hdlr",
        new Array(8).fill(0),
        [...handler].map((c) => c.charCodeAt(0)),
        new Array(13).fill(0),
      ),
      box(
        "minf",
        box(
          "stbl",
          box("stsd", [0, 0, 0, 0], u32(1), box("gpmd", new Array(6).fill(0), [0, 1])),
          box("stsc", [0, 0, 0, 0], u32(1), u32(1), u32(sizes.length), u32(1)),
          box("stsz", [0, 0, 0, 0], u32(0), u32(sizes.length), sizes.flatMap(u32)),
          box("stco", [0, 0, 0, 0], u32(1), u32(at)),
        ),
      ),
    ),
  );
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let p = 0; p + 8 <= b.length; ) {
    const size = view.getUint32(p);
    if (size < 8) break;
    if (String.fromCharCode(...b.subarray(p + 4, p + 8)) === "moov" && p + size <= b.length) {
      const out = cat(b.subarray(0, p + size), Uint8Array.from(trak), b.subarray(p + size));
      new DataView(out.buffer).setUint32(p, size + trak.length);
      return out;
    }
    p += size;
  }
  return b;
}

/**
 * The review's amplification shape inside any MP4: `tracks` video tracks, each one chunk of
 * `samples` fixed-size one-byte samples over a new `samples`-byte mdat at the end, and a GPS track
 * whose one sample is that mdat's last byte (so the metadata zeroing runs over all of them).
 */
function amplifiedTracks(b: Uint8Array, tracks: number, samples: number): Uint8Array {
  const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const box = (type: string, ...parts: number[][]) => {
    const body = parts.flat();
    return [...u32(body.length + 8), ...ascii(type), ...body];
  };
  const full = (type: string, ...parts: number[][]) => box(type, [0, 0, 0, 0], ...parts);
  const track = (handler: string, entry: number[], count: number, offset: number) =>
    box(
      "trak",
      full("tkhd", new Array(72).fill(0), u32(640 << 16), u32(480 << 16)),
      box(
        "mdia",
        full("hdlr", [0, 0, 0, 0], ascii(handler), new Array(12).fill(0)),
        box(
          "minf",
          box(
            "stbl",
            full("stsd", u32(1), entry),
            full("stsz", u32(1), u32(count)),
            full("stsc", u32(1), u32(1), u32(count), u32(1)),
            full("stco", u32(1), u32(offset)),
          ),
        ),
      ),
    );
  const avc1 = box("avc1", new Array(6).fill(0), [0, 1], new Array(16).fill(0), [2, 128, 1, 224], new Array(50).fill(0));
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let p = 0; p + 8 <= b.length; ) {
    const size = view.getUint32(p);
    if (size < 8) break;
    if (String.fromCharCode(...b.subarray(p + 4, p + 8)) === "moov" && p + size <= b.length) {
      const added = (offset: number) => [
        ...Array.from({ length: tracks }, () => track("vide", avc1, samples, offset)).flat(),
        ...track("meta", box("gpmd", new Array(6).fill(0), [0, 1]), 1, offset + samples - 1),
      ];
      const dataStart = b.length + added(0).length + 8;
      const extra = Uint8Array.from(added(dataStart));
      const mdat = new Uint8Array(8 + samples);
      mdat.set([...u32(8 + samples), ...ascii("mdat")]);
      const out = cat(b.subarray(0, p + size), extra, b.subarray(p + size), mdat);
      new DataView(out.buffer).setUint32(p, size + extra.length);
      return out;
    }
    p += size;
  }
  return b;
}

/**
 * Inflates what a file declares without adding the bytes: MP4 sample and chunk counts, fixed sample
 * sizes and samples per chunk; WebM element sizes (same width, near the maximum); for the frame-based
 * formats, many more frames. A parser that sizes work or memory by declarations fails the properties.
 */
function amplify(kind: Kind, b: Uint8Array, piece: readonly [number, number], target: number, value: number, field: number): Uint8Array {
  const out = Uint8Array.from(b);
  const view = new DataView(out.buffer);
  const put = (at: number, v: number) => {
    if (at >= 0 && at + 4 <= out.length) view.setUint32(at, v >>> 0);
  };
  if (kind === "mp4" && field === 2)
    return amplifiedTracks(out, 4 + (target % 13), Math.min(HEAVY ? 400_000 : 20_000, Math.max(1000, value)));
  if (kind === "mp4") {
    const sites: [string, number][] = [];
    for (let i = 4; i + 4 <= out.length; i++) {
      const type = String.fromCharCode(out[i] as number, out[i + 1] as number, out[i + 2] as number, out[i + 3] as number);
      if (type === "stsz" || type === "stz2" || type === "stsc" || type === "stco" || type === "co64") sites.push([type, i]);
    }
    const site = sites[target % Math.max(1, sites.length)];
    if (!site) return out;
    const [type, i] = site;
    if (type === "stsz") {
      if (field === 0) put(i + 8, 1);
      put(i + 12, value);
    } else if (type === "stz2") put(i + 12, value);
    else if (type === "stsc") put(field === 0 ? i + 8 : i + 16, value);
    else put(i + 8, value);
    return out;
  }
  if (kind === "webm") {
    const ids = [0x18538067, 0x1654ae6b, 0x1f43b675, 0x1549a966];
    const sites: number[] = [];
    for (let i = 0; i + 5 <= out.length; i++) if (ids.includes(view.getUint32(i))) sites.push(i + 4);
    const at = sites[target % Math.max(1, sites.length)];
    if (at === undefined) return out;
    const lead = out[at] as number;
    let width = 1;
    while (width <= 8 && !(lead & (0x80 >> (width - 1)))) width++;
    if (width > 8 || at + width > out.length) return out;
    out[at] = (0x80 >> (width - 1)) | (0xff >> width);
    for (let k = 1; k < width; k++) out[at + k] = 0xff;
    out[at + width - 1] = width === 1 ? (out[at] as number) & 0xfe : 0xfe; // never all ones ("unknown")
    return out;
  }
  return nest(kind, out, piece, 2000);
}

const MP4_CHAIN = ["trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex", "traf"];

/**
 * Deep nesting with consistent sizes: `depth` containers inside each other, appended inside moov
 * (MP4) or at the end of an unknown-size Segment (WebM), so a parser has to walk all of them.
 * Other kinds get the piece repeated `depth` times (bounded), which stresses the linear walks.
 */
function nest(kind: Kind, b: Uint8Array, piece: readonly [number, number], depth: number): Uint8Array {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (kind === "mp4") {
    for (let p = 0; p + 8 <= b.length; ) {
      const size = view.getUint32(p);
      if (size < 8) break;
      if (String.fromCharCode(...b.subarray(p + 4, p + 8)) === "moov" && p + size <= b.length) {
        const chain = new Uint8Array(depth * 8);
        const chainView = new DataView(chain.buffer);
        for (let i = 0; i < depth; i++) {
          chainView.setUint32(i * 8, (depth - i) * 8);
          chain.set(
            [...(MP4_CHAIN[i % MP4_CHAIN.length] as string)].map((c) => c.charCodeAt(0)),
            i * 8 + 4,
          );
        }
        const out = cat(b.subarray(0, p + size), chain, b.subarray(p + size));
        new DataView(out.buffer).setUint32(p, size + chain.length);
        return out;
      }
      p += size;
    }
    return b;
  }
  if (kind === "webm") {
    // TrackEntry elements nested in a Tracks element, each with an 8-byte size.
    const chain = new Uint8Array(4 + 8 + depth * 9);
    chain.set([0x16, 0x54, 0xae, 0x6b, 0x01], 0);
    const cv = new DataView(chain.buffer);
    cv.setUint32(8, depth * 9);
    for (let i = 0; i < depth; i++) {
      chain[12 + i * 9] = 0xae;
      chain[13 + i * 9] = 0x01;
      cv.setUint32(17 + i * 9, (depth - i - 1) * 9);
    }
    return cat(b, chain);
  }
  const [s, e] = piece;
  const copies = Math.min(depth, Math.max(1, Math.floor(200_000 / Math.max(1, e - s))));
  return cat(b.subarray(0, e), ...Array.from({ length: copies }, () => b.subarray(s, e)), b.subarray(e));
}

const u32be = (b: Uint8Array, i: number) =>
  (((b[i] ?? 0) << 24) | ((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0)) >>> 0;
const u32le = (b: Uint8Array, i: number) =>
  ((b[i] ?? 0) | ((b[i + 1] ?? 0) << 8) | ((b[i + 2] ?? 0) << 16) | ((b[i + 3] ?? 0) << 24)) >>> 0;

/**
 * Where the file's own pieces start (chunks, segments, boxes, blocks, elements), best effort and
 * never throwing, so that structure-aware mutations move whole pieces around.
 */
export function boundaries(kind: Kind, b: Uint8Array): number[] {
  const starts = new Set<number>([0]);
  const add = (n: number) => {
    if (n > 0 && n < b.length) starts.add(n);
  };
  try {
    if (kind === "png") {
      for (let p = 8; p + 8 <= b.length; p += 12 + u32be(b, p)) add(p);
    } else if (kind === "jpeg") {
      for (let i = 2; i + 1 < b.length; i++) {
        const m = b[i + 1] as number;
        if (b[i] === 0xff && m !== 0 && m !== 0xff && !(m >= 0xd0 && m <= 0xd7)) add(i);
      }
    } else if (kind === "webp") {
      for (let p = 12; p + 8 <= b.length; p += 8 + u32le(b, p + 4) + (u32le(b, p + 4) & 1)) add(p);
    } else if (kind === "mp4") {
      const walk = (from: number, to: number, depth: number) => {
        for (let p = from; p + 8 <= to; ) {
          add(p);
          const size = u32be(b, p);
          const type = String.fromCharCode(...b.subarray(p + 4, p + 8));
          if (size < 8) return;
          if (depth < 6 && ["moov", "trak", "mdia", "minf", "stbl", "udta", "edts", "dinf"].includes(type))
            walk(p + 8, Math.min(p + size, to), depth + 1);
          p += size;
        }
      };
      walk(0, b.length, 0);
    } else if (kind === "gif") {
      const packed = b[10] ?? 0;
      let p = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
      while (p < b.length) {
        add(p);
        const block = b[p];
        if (block === 0x3b) break;
        if (block === 0x2c) {
          const local = b[p + 9] ?? 0;
          p += 11 + (local & 0x80 ? 3 * (1 << ((local & 7) + 1)) : 0);
        } else if (block === 0x21) p += 2;
        else break;
        while (p < b.length && b[p] !== 0) p += 1 + (b[p] as number);
        p++;
      }
    } else if (kind === "webm") {
      // Every byte that could start a level-1 element or a cluster child.
      for (let i = 1; i + 4 <= b.length; i++) {
        const id4 = u32be(b, i);
        if ([0x18538067, 0x1549a966, 0x1654ae6b, 0x1f43b675, 0x1254c367, 0x1941a469, 0x114d9b74].includes(id4)) add(i);
        if (b[i] === 0xa3 || b[i] === 0xe7 || b[i] === 0xae || b[i] === 0xe0) add(i);
      }
    }
  } catch {
    // Best effort: whatever was found so far.
  }
  return [...starts].sort((x, y) => x - y);
}

/**
 * Bytes the sniffer reads: mutations leave them alone, so the sanitizer (not the sniffer, which has
 * its own tests) gets the input. WebM's DocType sits inside its first element, which is kept whole.
 */
const PROTECTED: Record<Kind, number> = { png: 8, jpeg: 3, gif: 6, webp: 12, mp4: 12, webm: 1 };

/** Applies the mutations in order, never touching the sniffed signature or the first piece. */
export function mutate(kind: Kind, seed: Uint8Array, mutations: readonly Mutation[]): Uint8Array {
  let b: Uint8Array = Uint8Array.from(seed);
  const docType = kind === "webm" ? Buffer.from(b.subarray(0, 64)).indexOf("webm") : -1;
  const lo = docType >= 0 ? docType + 4 : PROTECTED[kind];
  for (const m of mutations) {
    if (b.length <= lo + 1) break;
    const at = (n: number) => lo + (n % (b.length - lo));
    const pieces = () => {
      const s = boundaries(kind, b);
      const all = s.map((start, i) => [start, s[i + 1] ?? b.length] as const);
      return all.length > 1 ? all.slice(1) : all; // the first piece holds the signature
    };
    switch (m.op) {
      case "flip":
        b[at(m.at)] = (b[at(m.at)] as number) ^ (1 << m.bit);
        break;
      case "byte":
        b[at(m.at)] = m.value;
        break;
      case "truncate":
        b = b.slice(0, Math.max(lo + 1, at(m.at)));
        break;
      case "write32":
      case "write16": {
        const width = m.op === "write32" ? 4 : 2;
        if (b.length - lo < width) break;
        const p = lo + (m.at % (b.length - lo - width + 1));
        const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
        if (width === 4) view.setUint32(p, m.value >>> 0, m.little);
        else view.setUint16(p, m.value & 0xffff, m.little);
        break;
      }
      case "duplicate": {
        const list = pieces();
        const [s, e] = list[m.segment % list.length] as readonly [number, number];
        const to = Math.max(lo, (list[m.to % list.length] as readonly [number, number])[0]);
        b = cat(b.subarray(0, to), b.subarray(s, e), b.subarray(to));
        break;
      }
      case "swap": {
        const list = pieces();
        let i = m.a % list.length;
        let j = m.b % list.length;
        if (i === j) break;
        if (i > j) [i, j] = [j, i];
        const [s1, e1] = list[i] as readonly [number, number];
        const [s2, e2] = list[j] as readonly [number, number];
        if (s1 < lo) break;
        b = cat(b.subarray(0, s1), b.subarray(s2, e2), b.subarray(e1, s2), b.subarray(s1, e1), b.subarray(e2));
        break;
      }
      case "drop": {
        const list = pieces();
        const [s, e] = list[m.segment % list.length] as readonly [number, number];
        if (s < lo || list.length < 2) break;
        b = cat(b.subarray(0, s), b.subarray(e));
        break;
      }
      case "insert": {
        const p = at(m.at);
        b = cat(b.subarray(0, p), Uint8Array.from(m.bytes), b.subarray(p));
        break;
      }
      case "amplify": {
        const list = pieces();
        b = amplify(kind, b, list[m.target % list.length] as readonly [number, number], m.target, m.value, m.field);
        break;
      }
      case "metadataTrack":
        if (kind === "mp4") b = withMetadataTrack(b, m.sizes, m.chunk, m.handler);
        break;
      case "nest": {
        const list = pieces();
        b = nest(kind, b, list[m.segment % list.length] as readonly [number, number], m.depth);
        break;
      }
    }
  }
  return b;
}

/** Fuzzing budget: fixed and short in CI, configurable for a long local run. */
export const fuzzBudget = {
  seed: Number(process.env.EARFUL_FUZZ_SEED ?? 20261108),
  runs: Number(process.env.EARFUL_FUZZ_RUNS ?? 1500),
  /** Per property, in milliseconds. */
  timeLimit: Number(process.env.EARFUL_FUZZ_SECONDS ?? 4) * 1000,
};

/** Errors the sanitizer may answer with; anything else (a throw included) is a bug. */
export const DOCUMENTED_ERRORS = new Set([
  "file.malformed",
  "file.noVideo",
  "file.metadataTrack",
  "file.dimensionsTooLarge",
  "file.tooManyFrames",
  "file.animationTooLarge",
]);
/** The most a sanitized file may grow: the 36-byte orientation EXIF, a WebP pad byte. */
export const GROWTH_BOUND = 64;
/** Far above any honest parse of these inputs (they are under 100 KB); a hang or a blow-up crosses it. */
export const HANG_MS = 2000;

/**
 * The properties every input must satisfy, as the server would run it (kind from sniffing): no
 * exception, no hang, a documented refusal or an output of the same kind that is at most
 * GROWTH_BOUND larger (in a buffer no larger either, so nothing is allocated from declared sizes),
 * and idempotence. Throws an Error describing the first violation.
 */
export function checkSanitizer(input: Uint8Array, limits: Readonly<Limits> = DEFAULT_LIMITS, skipDimensionLimits = false): void {
  const kind = sniffFile(input);
  if (!kind) return; // refused before the sanitizer runs
  const memory = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  const memoryBefore = memory();
  const started = performance.now();
  let result: ReturnType<typeof sanitizeStructure>;
  try {
    result = sanitizeStructure(kind, input, limits, { skipDimensionLimits });
  } catch (error) {
    throw new Error(`${kind}: threw ${String(error)}`);
  }
  let elapsed = performance.now() - started;
  // Copies of the file at most: never memory in proportion to what the file declares.
  const grew = memory() - memoryBefore;
  if (grew > 64 * input.length + 256 * 1024 * 1024)
    throw new Error(`${kind}: memory grew ${Math.round(grew / 1e6)} MB for ${input.length} bytes`);
  // A blow-up in the parser is deterministic; a stall of the machine is not. Judge the fastest of
  // three runs, so only the first fails the property.
  for (let retry = 0; retry < 2 && elapsed > HANG_MS; retry++) {
    const again = performance.now();
    sanitizeStructure(kind, input, limits, { skipDimensionLimits });
    elapsed = Math.min(elapsed, performance.now() - again);
  }
  if (elapsed > HANG_MS) throw new Error(`${kind}: took ${Math.round(elapsed)} ms for ${input.length} bytes`);
  if (!result.ok) {
    if (!DOCUMENTED_ERRORS.has(result.error)) throw new Error(`${kind}: undocumented error ${result.error}`);
    return;
  }
  const out = result.bytes;
  if (sniffFile(out) !== kind) throw new Error(`${kind}: output sniffs as ${sniffFile(out)}`);
  if (out.length > input.length + GROWTH_BOUND) throw new Error(`${kind}: grew from ${input.length} to ${out.length} bytes`);
  if (out.buffer.byteLength > input.length + GROWTH_BOUND) throw new Error(`${kind}: output buffer is ${out.buffer.byteLength} bytes`);
  const again = sanitizeStructure(kind, out, limits, { skipDimensionLimits });
  if (!again.ok) throw new Error(`${kind}: sanitized output refused as ${again.error}`);
  if (again.bytes.length !== out.length || !again.bytes.every((v, i) => v === out[i])) throw new Error(`${kind}: not idempotent`);
}

/** Base64 for a minimised failing input, to paste into a regression case. */
export const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** fast-check itself, so tests need no direct dependency on it. */
export { fc };
