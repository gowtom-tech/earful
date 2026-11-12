/**
 * The structural sanitizer: parses each accepted format just far enough to cut anything after the
 * file's proper end, drop metadata (EXIF, GPS, XMP, comments, location boxes), and read the
 * declared dimensions before anything decodes the pixels. It never decodes, so it cannot be hit by
 * a decoder bug, and it needs no dependency.
 *
 * The rules are part of contract v1 (docs/contract.md, "Sanitizing") and the .NET implementation
 * produces byte-identical output; contract/sanitize holds the golden files both are tested against.
 */
import { h264SpsSize, hevcSpsSize, MalformedStream, vp8FrameSize, vp9FrameSizes } from "./codecs.js";
import type { Limits } from "./rules.js";
import type { FileKind } from "./sniff.js";

/** Why a file was refused, as a message key. */
export type SanitizeError =
  | "file.malformed"
  | "file.noVideo"
  | "file.metadataTrack"
  | "file.dimensionsTooLarge"
  | "file.tooManyFrames"
  | "file.animationTooLarge";

/** The outcome of {@link sanitizeStructure}. */
export type SanitizeResult =
  | { ok: true; bytes: Uint8Array; width: number; height: number; frames: number }
  | { ok: false; error: SanitizeError };

/** Options of {@link sanitizeStructure}. */
export interface SanitizeOptions {
  /** Read but do not enforce the dimension and frame limits. Dangerous: see docs/attachment-security.md. */
  skipDimensionLimits?: boolean;
  /**
   * Keep MP4 timed-metadata tracks (GPS, sensors) intact instead of zeroing their samples. Dangerous:
   * see docs/attachment-security.md.
   */
  allowMetadataTracks?: boolean;
}

/** Thrown inside a parser; turned into `file.malformed`. */
class Malformed extends Error {}

function fail(): never {
  throw new Malformed("malformed");
}

/** Thrown when a video file holds no video track; turned into `file.noVideo`. */
class NoVideo extends Error {}

function noVideo(): never {
  throw new NoVideo("no video");
}

/**
 * The picture and frame sizes a file declares, summed up as they are read: the first (the canvas,
 * reported as the file's size), the longest side and the largest area. That is all the limits need,
 * and it costs nothing per frame.
 */
class Sizes {
  first: [number, number] | null = null;
  maxSide = 0;
  maxArea = 0;

  add(width: number, height: number) {
    if (!this.first) this.first = [width, height];
    this.maxSide = Math.max(this.maxSide, width, height);
    this.maxArea = Math.max(this.maxArea, width * height);
  }
}

/**
 * Builds a file from ranges of the input and a few literal bytes. Adjacent input ranges merge, and
 * both are kept in typed arrays, so a file of a million tiny kept parts costs a few arrays, not a
 * million objects (a view per part is about 80 bytes of heap for every 2 bytes of input).
 */
class Writer {
  /** (source, start, end) triples: source 0 is the input, 1 the literal bytes. */
  #ops = new Uint32Array(3 * 16);
  #count = 0;
  #literals = new Uint8Array(64);
  #literalLength = 0;
  length = 0;

  #push(source: number, start: number, end: number) {
    if (end <= start) return;
    const last = (this.#count - 1) * 3;
    if (this.#count > 0 && this.#ops[last] === source && this.#ops[last + 2] === start) {
      this.#ops[last + 2] = end;
    } else {
      if ((this.#count + 1) * 3 > this.#ops.length) {
        const grown = new Uint32Array(this.#ops.length * 2);
        grown.set(this.#ops);
        this.#ops = grown;
      }
      this.#ops.set([source, start, end], this.#count * 3);
      this.#count++;
    }
    this.length += end - start;
  }

  /** Bytes `[start, end)` of the input. */
  copy(start: number, end: number) {
    this.#push(0, start, end);
  }

  /** Bytes that are not in the input. */
  bytes(values: ArrayLike<number>) {
    if (this.#literalLength + values.length > this.#literals.length) {
      const grown = new Uint8Array(Math.max(this.#literals.length * 2, this.#literalLength + values.length));
      grown.set(this.#literals);
      this.#literals = grown;
    }
    this.#literals.set(values, this.#literalLength);
    this.#push(1, this.#literalLength, this.#literalLength + values.length);
    this.#literalLength += values.length;
  }

  /** The file, in one buffer. */
  build(input: Uint8Array): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (let i = 0; i < this.#count * 3; i += 3) {
      const source = this.#ops[i] === 0 ? input : this.#literals;
      const start = this.#ops[i + 1] as number;
      const end = this.#ops[i + 2] as number;
      out.set(source.subarray(start, end), at);
      at += end - start;
    }
    return out;
  }
}

interface Parsed {
  bytes: Uint8Array;
  /** Every picture or frame size the headers declare (canvas, frames, tracks), summed up. */
  sizes: Sizes;
  frames: number;
  /** An MP4 timed-metadata track (GPS, sensors) whose samples could not be zeroed safely. */
  metadataTrack?: boolean;
}

const u16be = (b: Uint8Array, i: number) => ((b[i] as number) << 8) | (b[i + 1] as number);
const u16le = (b: Uint8Array, i: number) => (b[i] as number) | ((b[i + 1] as number) << 8);
const u24le = (b: Uint8Array, i: number) => (b[i] as number) | ((b[i + 1] as number) << 8) | ((b[i + 2] as number) << 16);
const u32be = (b: Uint8Array, i: number) =>
  (((b[i] as number) << 24) | ((b[i + 1] as number) << 16) | ((b[i + 2] as number) << 8) | (b[i + 3] as number)) >>> 0;
const u32le = (b: Uint8Array, i: number) => (u24le(b, i) | ((b[i + 3] as number) << 24)) >>> 0;
const fourcc = (b: Uint8Array, i: number) =>
  String.fromCharCode(b[i] as number, b[i + 1] as number, b[i + 2] as number, b[i + 3] as number);
const startsWithAscii = (b: Uint8Array, at: number, text: string) => {
  if (at + text.length > b.length) return false;
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

// ---------------------------------------------------------------------------------------------
// PNG: walk the chunks to IEND; keep the critical chunks and the ancillary ones that change how
// the picture looks; drop text, eXIf, tIME and anything unknown.

const PNG_CRITICAL = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);
const PNG_KEEP = new Set(["tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "cLLI", "bKGD", "pHYs", "acTL", "fcTL", "fdAT"]);
/** Chunks whose length the PNG specification fixes. */
const PNG_FIXED_LENGTH: Record<string, number> = { cHRM: 32, gAMA: 4, sRGB: 1, cICP: 4, mDCV: 24, cLLI: 8, pHYs: 9, acTL: 8, fcTL: 26 };
/** Lengths by colour type (0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA). */
const PNG_SBIT_LENGTH: Record<number, number> = { 0: 1, 2: 3, 3: 3, 4: 2, 6: 4 };
const PNG_BKGD_LENGTH: Record<number, number> = { 0: 2, 4: 2, 2: 6, 6: 6, 3: 1 };
const PNG_IEND = Uint8Array.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/**
 * Whether a kept ancillary chunk has exactly the length the specification gives it, so that
 * nothing else (a ZIP, a script) can ride inside it. Chunks that fail are dropped.
 */
function pngChunkFits(b: Uint8Array, type: string, data: number, length: number, colorType: number): boolean {
  const fixed = PNG_FIXED_LENGTH[type];
  if (fixed !== undefined) return length === fixed;
  switch (type) {
    case "sBIT":
      return length === PNG_SBIT_LENGTH[colorType];
    case "bKGD":
      return length === PNG_BKGD_LENGTH[colorType];
    case "tRNS":
      return colorType === 0 ? length === 2 : colorType === 2 ? length === 6 : colorType === 3 ? length >= 1 && length <= 256 : false;
    case "iCCP": {
      // A 1-79 byte name, a NUL, compression method 0, then the compressed profile.
      let nul = -1;
      for (let i = 0; i < Math.min(length, 80); i++) {
        if (b[data + i] === 0) {
          nul = i;
          break;
        }
      }
      return nul >= 1 && nul + 2 < length && b[data + nul + 1] === 0;
    }
    case "fdAT":
      return length >= 4;
    default:
      return false;
  }
}

function isLetter(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/**
 * Whether a PLTE is kept: an indexed picture's palette, of whole RGB entries it can use, is; a
 * truecolor picture's (only a suggestion, and room for a payload) is dropped; a grayscale picture
 * may not have one.
 */
function keepPalette(colorType: number, bitDepth: number, length: number): boolean {
  if (colorType === 2 || colorType === 6) return false;
  if (colorType !== 3 || length % 3 !== 0 || length / 3 > Math.min(256, 2 ** bitDepth)) fail();
  return true;
}

function parsePng(b: Uint8Array): Parsed {
  const out = new Writer();
  out.copy(0, 8);
  let pos = 8;
  let width = 0;
  let height = 0;
  let seenHeader = false;
  let bitDepth = 0;
  let seenData = false;
  let frames = 0;
  let colorType = 0;
  for (;;) {
    if (pos + 8 > b.length) fail();
    const length = u32be(b, pos);
    if (length > 0x7fffffff) fail();
    for (let i = 4; i < 8; i++) if (!isLetter(b[pos + i] as number)) fail();
    const type = fourcc(b, pos + 4);
    const end = pos + 12 + length;
    if (end > b.length) fail();
    if (!seenHeader) {
      if (type !== "IHDR" || length !== 13) fail();
      width = u32be(b, pos + 8);
      height = u32be(b, pos + 12);
      if (width === 0 || height === 0) fail();
      colorType = b[pos + 17] as number;
      bitDepth = b[pos + 16] as number;
      seenHeader = true;
    } else if (type === "IHDR") {
      fail();
    }
    if (type === "IEND") {
      out.bytes(PNG_IEND); // always empty: nothing may follow the picture, not even inside IEND
      break;
    }
    if (type === "PLTE") {
      if (keepPalette(colorType, bitDepth, length)) out.copy(pos, end);
    } else if (PNG_CRITICAL.has(type)) {
      if (type === "IDAT") seenData = true;
      out.copy(pos, end);
    } else if ((b[pos + 4] as number) < 0x61) {
      // An unknown critical chunk: a decoder must refuse the file, so do we.
      fail();
    } else if (PNG_KEEP.has(type) && pngChunkFits(b, type, pos + 8, length, colorType)) {
      if (type === "fcTL") {
        // An animation frame must lie inside the canvas.
        const fw = u32be(b, pos + 12);
        const fh = u32be(b, pos + 16);
        const fx = u32be(b, pos + 20);
        const fy = u32be(b, pos + 24);
        if (fw === 0 || fh === 0 || fx + fw > width || fy + fh > height) fail();
        frames++;
      }
      out.copy(pos, end);
    }
    pos = end;
  }
  if (!seenData) fail();
  const sizes = new Sizes();
  sizes.add(width, height);
  return { bytes: out.build(b), sizes, frames: Math.max(frames, 1) };
}

// ---------------------------------------------------------------------------------------------
// JPEG: walk the segments to EOI; keep the ones that decode the picture plus APP0 (JFIF), APP2
// ICC profiles and APP14 (Adobe); drop EXIF, XMP, APP13 (Photoshop), COM and the rest. The EXIF
// orientation is kept as a minimal EXIF segment, so phone photos are not shown sideways.

/** The most scans (SOS segments) a JPEG may have. */
const MAX_JPEG_SCANS = 100;

/** SOFn markers: C0-C3, C5-C7, C9-CB, CD-CF. */
const isStartOfFrame = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
/** Tables and other segments a decoder needs: DHT, DAC, DQT, DNL, DRI, DHP, EXP. */
const isTable = (m: number) => m === 0xc4 || m === 0xcc || (m >= 0xdb && m <= 0xdf) || m === 0xdc;

/** The orientation (2-8) in an EXIF APP1 payload, or 0 when it has none worth keeping. */
function exifOrientation(b: Uint8Array, start: number, end: number): number {
  const tiff = start + 6; // after "Exif\0\0"
  if (tiff + 8 > end) return 0;
  const little = b[tiff] === 0x49 && b[tiff + 1] === 0x49;
  const big = b[tiff] === 0x4d && b[tiff + 1] === 0x4d;
  if (!little && !big) return 0;
  const r16 = (i: number) => (little ? u16le(b, i) : u16be(b, i));
  const r32 = (i: number) => (little ? u32le(b, i) : u32be(b, i));
  if (r16(tiff + 2) !== 42) return 0;
  const ifd = tiff + r32(tiff + 4);
  if (ifd + 2 > end || ifd < tiff) return 0;
  const count = r16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return 0;
    if (r16(entry) === 0x0112 && r16(entry + 2) === 3 && r32(entry + 4) === 1) {
      const value = r16(entry + 8);
      return value >= 2 && value <= 8 ? value : 0;
    }
  }
  return 0;
}

/** APP1 with only the orientation: "Exif\0\0", big-endian TIFF, one IFD entry. */
function orientationSegment(orientation: number): Uint8Array {
  return Uint8Array.from([
    0xff,
    0xe1,
    0x00,
    0x22,
    0x45,
    0x78,
    0x69,
    0x66,
    0x00,
    0x00,
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08,
    0x00,
    0x01,
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    orientation,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ]);
}

function parseJpeg(b: Uint8Array): Parsed {
  const body = new Writer();
  /** Where the first kept part ends, and whether it is an APP0 (JFIF wants to be first). */
  let firstEnd = -1;
  let firstIsApp0 = false;
  const kept = (isApp0: boolean) => {
    if (firstEnd < 0) {
      firstEnd = body.length;
      firstIsApp0 = isApp0;
    }
  };
  let pos = 2;
  let width = 0;
  let height = 0;
  let seenFrame = false;
  let seenScan = false;
  let scans = 0;
  let orientation = 0;
  for (;;) {
    if (pos + 2 > b.length) fail();
    if (b[pos] !== 0xff) fail();
    const marker = b[pos + 1] as number;
    if (marker === 0xff) {
      pos++; // fill byte
      continue;
    }
    if (marker === 0xd9) break;
    if (marker === 0xd8) fail();
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      body.copy(pos, pos + 2);
      kept(false);
      pos += 2;
      continue;
    }
    if (pos + 4 > b.length) fail();
    const length = u16be(b, pos + 2);
    if (length < 2) fail();
    const end = pos + 2 + length;
    if (end > b.length) fail();
    const payload = pos + 4;
    const segment = () => {
      body.copy(pos, end);
      kept(false);
    };
    if (marker === 0xe0) {
      // Only a real JFIF header, rewritten without its thumbnail (an uncropped copy of the picture).
      if (startsWithAscii(b, payload, "JFIF\0") && length >= 16) {
        body.copy(pos, pos + 2);
        body.bytes([0x00, 0x10]);
        body.copy(payload, payload + 12);
        body.bytes([0, 0]);
        kept(true);
      }
    } else if (marker === 0xe1) {
      if (orientation === 0 && startsWithAscii(b, payload, "Exif\0\0") && payload + 6 <= end)
        orientation = exifOrientation(b, payload, end);
    } else if (marker === 0xe2) {
      if (startsWithAscii(b, payload, "ICC_PROFILE\0") && payload + 12 <= end) segment();
    } else if (marker === 0xee) {
      if (startsWithAscii(b, payload, "Adobe") && length === 14) segment();
    } else if ((marker >= 0xe3 && marker <= 0xef) || marker === 0xfe) {
      // Other application segments (APP13 Photoshop/IPTC, ...) and comments: dropped.
    } else if (isStartOfFrame(marker)) {
      if (seenFrame || length < 8) fail();
      height = u16be(b, payload + 1);
      width = u16be(b, payload + 3);
      if (width === 0 || height === 0) fail();
      seenFrame = true;
      segment();
    } else if (isTable(marker)) {
      segment();
    } else if (marker === 0xda) {
      if (!seenFrame) fail();
      seenScan = true;
      // Each progressive scan costs a decoder a pass over the picture (libjpeg-turbo's CPU limit).
      if (++scans > MAX_JPEG_SCANS) fail();
      // The entropy-coded data runs to the next marker that is not a stuffed 0xFF00 or a restart.
      let i = end;
      for (;;) {
        if (i + 1 >= b.length) fail();
        if (b[i] === 0xff) {
          const next = b[i + 1] as number;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      body.copy(pos, i);
      kept(false);
      pos = i;
      continue;
    } else {
      fail();
    }
    pos = end;
  }
  if (!seenScan) fail();
  // SOI, then any leading APP0 (JFIF wants to be first), then the orientation, then the rest.
  const keptBytes = body.build(b);
  const split = orientation && firstIsApp0 ? firstEnd : 0;
  const exif = orientation ? orientationSegment(orientation) : new Uint8Array(0);
  const out = new Uint8Array(2 + exif.length + keptBytes.length + 2);
  out.set([0xff, 0xd8]);
  out.set(keptBytes.subarray(0, split), 2);
  out.set(exif, 2 + split);
  out.set(keptBytes.subarray(split), 2 + split + exif.length);
  out.set([0xff, 0xd9], out.length - 2);
  const sizes = new Sizes();
  sizes.add(width, height);
  return { bytes: out, sizes, frames: 1 };
}

// ---------------------------------------------------------------------------------------------
// GIF: walk the blocks to the trailer; keep image data, graphic control and the looping
// (NETSCAPE2.0 / ANIMEXTS1.0) application extension; drop comments, plain text and other
// application extensions (XMP lives in one).

/** The end of the data sub-blocks starting at `at` (just past the zero terminator). */
function subBlocksEnd(b: Uint8Array, at: number): number {
  let p = at;
  for (;;) {
    if (p >= b.length) fail();
    const n = b[p] as number;
    p++;
    if (n === 0) return p;
    p += n;
    if (p > b.length) fail();
  }
}

/**
 * The GIF extension at `at`: where it ends and what of it is kept. A graphic control extension is
 * one 4-byte block, rewritten as just that and held back until an image follows (`control`); the
 * looping extension keeps its one 3-byte block; everything else (comments, XMP, sub-blocks after
 * those blocks, where a payload can hide) is dropped.
 */
function gifExtension(b: Uint8Array, at: number): { end: number; control?: Uint8Array; kept?: Uint8Array } {
  const end = subBlocksEnd(b, at + 2);
  const label = b[at + 1];
  if (label === 0xf9) {
    if (b[at + 2] !== 4) fail();
    return { end, control: Uint8Array.from([0x21, 0xf9, 4, ...b.subarray(at + 3, at + 7), 0]) };
  }
  const looping =
    label === 0xff && b[at + 2] === 11 && (startsWithAscii(b, at + 3, "NETSCAPE2.0") || startsWithAscii(b, at + 3, "ANIMEXTS1.0"));
  if (looping && b[at + 14] === 3) return { end, kept: Uint8Array.from([...b.subarray(at, at + 18), 0]) };
  return { end };
}

function parseGif(b: Uint8Array): Parsed {
  if (b.length < 13) fail();
  const canvasWidth = u16le(b, 6);
  const canvasHeight = u16le(b, 8);
  const sizes = new Sizes();
  sizes.add(canvasWidth, canvasHeight);
  const packed = b[10] as number;
  let pos = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 7) + 1)) : 0);
  if (pos > b.length) fail();
  const out = new Writer();
  out.copy(0, pos);
  let frames = 0;
  /** Buffered GCE bytes waiting for an image descriptor to attach to; null = nothing pending. */
  let pendingGce: Uint8Array | null = null;
  for (;;) {
    if (pos >= b.length) fail();
    const block = b[pos];
    if (block === 0x3b) {
      // Trailer: drop any trailing GCE that no image follows.
      out.copy(pos, pos + 1);
      break;
    }
    if (block === 0x2c) {
      // An image descriptor: flush the pending GCE (if any) immediately before the image.
      if (pendingGce) {
        out.bytes(pendingGce);
        pendingGce = null;
      }
      if (pos + 10 > b.length) fail();
      const fw = u16le(b, pos + 5);
      const fh = u16le(b, pos + 7);
      // A frame must lie inside the logical screen.
      if (u16le(b, pos + 1) + fw > canvasWidth || u16le(b, pos + 3) + fh > canvasHeight) fail();
      sizes.add(fw, fh);
      const local = b[pos + 9] as number;
      const data = pos + 10 + (local & 0x80 ? 3 * (1 << ((local & 7) + 1)) : 0) + 1; // + LZW minimum code size
      if (data > b.length) fail();
      const end = subBlocksEnd(b, data);
      out.copy(pos, end);
      frames++;
      pos = end;
    } else if (block === 0x21) {
      if (pos + 2 > b.length) fail();
      const extension = gifExtension(b, pos);
      if (extension.control) pendingGce = extension.control;
      else if (extension.kept) out.bytes(extension.kept);
      pos = extension.end;
    } else {
      fail();
    }
  }
  if (frames === 0) fail();
  return { bytes: out.build(b), sizes, frames };
}

// ---------------------------------------------------------------------------------------------
// WebP: cut to the RIFF size; keep the picture chunks; drop EXIF, XMP and unknown chunks; clear
// the EXIF and XMP flags in VP8X and write the new RIFF size.

const fourccOf = (text: string) =>
  ((text.charCodeAt(0) << 24) | (text.charCodeAt(1) << 16) | (text.charCodeAt(2) << 8) | text.charCodeAt(3)) >>> 0;
const VP8 = fourccOf("VP8 ");
const VP8L = fourccOf("VP8L");
const VP8X = fourccOf("VP8X");
const ANMF = fourccOf("ANMF");
const ALPH = fourccOf("ALPH");
const WEBP_EXTENDED_KEEP = new Set(["VP8X", "ICCP", "ANIM", "ANMF", "ALPH", "VP8 ", "VP8L"].map(fourccOf));

/** The RIFF chunk at `at` within `end`: its type, its bytes (without the pad byte), where the next starts. */
function riffChunkAt(b: Uint8Array, at: number, end: number): { type: number; whole: Uint8Array; next: number } {
  if (at + 8 > end) fail();
  const size = u32le(b, at + 4);
  const dataEnd = at + 8 + size;
  if (dataEnd > end) fail();
  return { type: u32be(b, at), whole: b.subarray(at, dataEnd), next: Math.min(dataEnd + (size & 1), end) };
}

/** A chunk's bytes with its pad byte, so the next chunk starts on an even offset. */
const padded = (whole: Uint8Array) => (whole.length % 2 === 0 ? whole : Uint8Array.from([...whole, 0]));

/**
 * An animation frame rebuilt from its 16-byte header, an optional ALPH and its VP8 or VP8L: any
 * other chunk inside it (EXIF with GPS, XMP, unknown) is dropped. Returns the whole ANMF chunk.
 */
function webpFrame(b: Uint8Array, start: number, size: number): Uint8Array {
  if (size < 16) fail();
  const end = start + size;
  const parts: Uint8Array[] = [b.subarray(start, start + 16)];
  let chunk = riffChunkAt(b, start + 16, end);
  if (chunk.type === ALPH) {
    parts.push(padded(chunk.whole));
    chunk = riffChunkAt(b, chunk.next, end);
  }
  if (chunk.type !== VP8 && chunk.type !== VP8L) fail();
  parts.push(padded(chunk.whole));
  const length = parts.reduce((n, part) => n + part.length, 0);
  const frame = new Uint8Array(8 + length);
  frame.set([0x41, 0x4e, 0x4d, 0x46, length & 0xff, (length >>> 8) & 0xff, (length >>> 16) & 0xff, length >>> 24]); // "ANMF", size
  let at = 8;
  for (const part of parts) {
    frame.set(part, at);
    at += part.length;
  }
  return frame;
}

function vp8Size(b: Uint8Array, at: number, length: number): [number, number] {
  if (length < 10 || b[at + 3] !== 0x9d || b[at + 4] !== 0x01 || b[at + 5] !== 0x2a) fail();
  const size: [number, number] = [u16le(b, at + 6) & 0x3fff, u16le(b, at + 8) & 0x3fff];
  if (size[0] === 0 || size[1] === 0) fail();
  return size;
}

function vp8lSize(b: Uint8Array, at: number, length: number): [number, number] {
  if (length < 5 || b[at] !== 0x2f) fail();
  const bits = u32le(b, at + 1);
  return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
}

function parseWebp(b: Uint8Array): Parsed {
  if (b.length < 12) fail();
  const riff = u32le(b, 4);
  if (riff < 4 || 8 + riff > b.length) fail();
  const end = 8 + riff;
  // (fourcc, data start, size) per chunk, in one growable typed array: no object per chunk.
  let chunks = new Uint32Array(3 * 16);
  let count = 0;
  let pos = 12;
  while (pos < end) {
    if (pos + 8 > end) fail();
    const size = u32le(b, pos + 4);
    const dataEnd = pos + 8 + size;
    if (dataEnd > end) fail();
    if ((count + 1) * 3 > chunks.length) {
      const grown = new Uint32Array(chunks.length * 2);
      grown.set(chunks);
      chunks = grown;
    }
    chunks.set([u32be(b, pos), pos + 8, size], count * 3);
    count++;
    // A missing pad byte after the very last chunk is tolerated (and written back).
    pos = Math.min(dataEnd + (size & 1), end);
  }
  if (count === 0) fail();
  const typeOf = (i: number) => chunks[i * 3] as number;
  const startOf = (i: number) => chunks[i * 3 + 1] as number;
  const sizeOf = (i: number) => chunks[i * 3 + 2] as number;
  const sizes = new Sizes();
  let frames = 1;
  let flags = -1;
  /** Simple format: only the first chunk. Extended: every chunk of a kept kind. */
  let keep: (i: number) => boolean;
  const first = typeOf(0);
  if (first === VP8) {
    const [w, h] = vp8Size(b, startOf(0), sizeOf(0));
    sizes.add(w, h);
    keep = (i) => i === 0;
  } else if (first === VP8L) {
    const [w, h] = vp8lSize(b, startOf(0), sizeOf(0));
    sizes.add(w, h);
    keep = (i) => i === 0;
  } else if (first === VP8X) {
    if (sizeOf(0) < 10) fail();
    flags = (b[startOf(0)] as number) & ~0x0c;
    const canvasWidth = u24le(b, startOf(0) + 4) + 1;
    const canvasHeight = u24le(b, startOf(0) + 7) + 1;
    sizes.add(canvasWidth, canvasHeight);
    keep = (i) => WEBP_EXTENDED_KEEP.has(typeOf(i));
    let animationFrames = 0;
    let stills = 0;
    for (let i = 1; i < count; i++) {
      const type = typeOf(i);
      const start = startOf(i);
      if (type === VP8X) fail();
      if (type === ANMF) {
        if (sizeOf(i) < 16) fail();
        const fw = u24le(b, start + 6) + 1;
        const fh = u24le(b, start + 9) + 1;
        // A frame (offsets in units of 2 pixels) must lie inside the canvas.
        if (u24le(b, start) * 2 + fw > canvasWidth || u24le(b, start + 3) * 2 + fh > canvasHeight) fail();
        sizes.add(fw, fh);
        animationFrames++;
      } else if (type === VP8) {
        const [w, h] = vp8Size(b, start, sizeOf(i));
        sizes.add(w, h);
        stills++;
      } else if (type === VP8L) {
        const [w, h] = vp8lSize(b, start, sizeOf(i));
        sizes.add(w, h);
        stills++;
      }
    }
    if (animationFrames === 0 && stills === 0) fail();
    frames = Math.max(animationFrames, 1);
  } else {
    fail();
  }
  // RIFF, a size written below, WEBP, then the kept chunks as they are (VP8X with new flags, a
  // pad byte of 0 after odd-sized data).
  const out = new Writer();
  out.copy(0, 4);
  out.bytes([0, 0, 0, 0]);
  out.copy(8, 12);
  for (let i = 0; i < count; i++) {
    if (!keep(i)) continue;
    const start = startOf(i);
    const size = sizeOf(i);
    if (typeOf(i) === VP8X) {
      out.copy(start - 8, start);
      out.bytes([flags]);
      out.copy(start + 1, start + size);
    } else if (typeOf(i) === ANMF) {
      out.bytes(webpFrame(b, start, size));
    } else {
      out.copy(start - 8, start + size);
    }
    // A rebuilt frame is always of even length: only a chunk copied as it was needs its pad byte.
    if (size & 1 && typeOf(i) !== ANMF) out.bytes([0]);
  }
  const bytes = out.build(b);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  return { bytes, sizes, frames };
}

// ---------------------------------------------------------------------------------------------
// MP4 (ISO base media): cut after the last top-level box; turn location, metadata and side boxes
// (udta, meta, uuid, XMP_, ©xyz, wide, emsg, pdin, sidx, prft), unknown boxes in the movie and
// fragment structure, and any mdat no chunk offset points into, into `free` boxes of the same size
// with zeroed content, and zero existing free/skip boxes, so every chunk offset stays valid. Video is
// H.264 or HEVC: every SPS, in the sample entry or in a sample, is read for the size a decoder
// allocates, and every video sample must be well-formed NAL units. Every byte of a kept mdat that no
// sample covers is zeroed. Timed metadata and text tracks (GPS, sensors, subtitles) are zeroed,
// or the file refused when that cannot be done safely, unless allowed.

const MP4_TOP = new Set([
  "ftyp",
  "moov",
  "mdat",
  "free",
  "skip",
  "wide",
  "moof",
  "mfra",
  "styp",
  "sidx",
  "ssix",
  "prft",
  "pdin",
  "emsg",
  "uuid",
  "meta",
  "udta",
]);
const MP4_NEUTRALISE = new Set(["udta", "meta", "uuid", "XMP_", "©xyz", "wide", "emsg", "pdin", "sidx", "prft"]);
const MP4_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "dinf", "stbl", "edts", "mvex", "moof", "traf", "mfra"]);
/** Containers whose children must be known boxes: anything else becomes a zeroed free box. */
const MP4_STRICT_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "mvex", "moof", "traf"]);
/** The boxes the movie and fragment structure may hold (ISO 14496-12); the rest are neutralised. */
const MP4_KNOWN_CHILDREN = new Set([
  ...MP4_CONTAINERS,
  ...MP4_NEUTRALISE,
  ..."free skip mvhd tkhd tref elst mdhd hdlr vmhd smhd nmhd sthd hmhd dref stsd stts ctts cslg stss stps sdtp sbgp sgpd".split(" "),
  ..."stsz stz2 stsc stco co64 subs saiz saio mehd trex leva mfhd tfhd tfdt trun senc iods".split(" "),
]);
/** ftyp and styp hold a major brand, a minor version and compatible brands: 14 of them at most. */
const MAX_BRANDS_PAYLOAD = 64;
/** Containers nested deeper than this below the top level are refused (moov's children are level 1). */
const MAX_MP4_DEPTH = 16;
/**
 * Track handlers and sample entries that carry timed metadata or text: GoPro GPMF, Android camm,
 * QuickTime mebx, subtitles and captions (which can hold anything, the location included).
 */
const MP4_METADATA_HANDLERS = new Set(["meta", "camm", "text", "sbtl", "subt"]);
const MP4_METADATA_ENTRIES = new Set(["gpmd", "camm", "mebx", "mett", "metx", "urim", "tx3g", "wvtt", "stpp", "c608", "c708"]);
/** The only video an MP4 may carry: H.264 or HEVC, whose parameter sets say what a decoder allocates. */
const MP4_AVC_ENTRIES = new Set(["avc1", "avc3"]);
const MP4_HEVC_ENTRIES = new Set(["hvc1", "hev1"]);
/** A VisualSampleEntry's fixed fields (ISO 14496-12 12.1.3), before its child boxes. */
const VISUAL_ENTRY_FIELDS = 78;

interface Box {
  type: string;
  start: number;
  header: number;
  end: number;
}

interface SampleEntry extends Box {
  width: number;
  height: number;
}

/** How a video track's samples are read: NAL units behind big-endian lengths of `lengthSize` bytes. */
interface VideoStream {
  hevc: boolean;
  lengthSize: number;
}

interface Track {
  /** track_ID from tkhd, which fragments refer to. */
  id: number;
  /** From the hdlr directly under mdia (QuickTime puts a second, dhlr, hdlr under minf). */
  handler: string;
  tkhd: [number, number] | null;
  entries: SampleEntry[];
  /** Sample sizes: stsz (constant or listed) or stz2 (packed fields). */
  sampleSizes: { count: number; constant: number; at: number; field: number } | null;
  /** stsc: entry count and where its 12-byte entries start. */
  stsc: { count: number; at: number } | null;
  /** This track's chunk offsets, from stco or co64. */
  chunks: number[];
  /** Set for a video track once its sample entries are checked. */
  video: VideoStream | null;
  metadata: boolean;
}

interface Mp4State {
  tracks: Track[];
  /** Every chunk offset from stco and co64. */
  offsets: number[];
  /** Samples and chunks the tables and fragments declare, all tracks together, against maxVideoSamples. */
  samples: number;
  chunks: number;
  maxSamples: number;
  /** trex default_sample_size by track_ID, for fragments whose tfhd gives none. */
  trexSizes: Map<number, number>;
}

/** Sample entries that are pictures: their width and height are checked on every track. */
const MP4_VISUAL_ENTRIES = new Set([
  "avc1",
  "avc2",
  "avc3",
  "avc4",
  "hvc1",
  "hev1",
  "dvh1",
  "dvhe",
  "dva1",
  "dvav",
  "vvc1",
  "vvi1",
  "evc1",
  "av01",
  "vp08",
  "vp09",
  "mp4v",
  "s263",
  "h263",
  "encv",
  "jpeg",
  "mjpa",
  "mjpb",
  "mjp2",
  "png ",
  "apch",
  "apcn",
  "apcs",
  "apco",
  "ap4h",
  "ap4x",
  "raw ",
  "2vuy",
  "yuv2",
  "cvid",
  "SVQ3",
  "dvc ",
  "dvcp",
  "vc-1",
  "avs3",
]);

/** The box at `pos` within `[pos, limit)`, or null when it does not fit. */
function readBox(b: Uint8Array, pos: number, limit: number): Box | null {
  if (pos + 8 > limit) return null;
  const type = fourcc(b, pos + 4);
  let size = u32be(b, pos);
  let header = 8;
  if (size === 1) {
    if (pos + 16 > limit) return null;
    size = u64be(b, pos + 8);
    header = 16;
  } else if (size === 0) {
    size = limit - pos;
  }
  if (size < header || pos + size > limit) return null;
  return { type, start: pos, header, end: pos + size };
}

/** A 64-bit big-endian number; anything past 2^53 becomes MAX_SAFE_INTEGER, which fits nowhere. */
function u64be(b: Uint8Array, at: number): number {
  const high = u32be(b, at);
  return high > 0x1fffff ? Number.MAX_SAFE_INTEGER : high * 0x100000000 + u32be(b, at + 4);
}

/** Visits each child box of `[start, end)`; a child that does not fit is malformed. */
function mp4Children(b: Uint8Array, start: number, end: number, visit: (box: Box) => void) {
  for (let pos = start; pos < end; ) {
    const box = readBox(b, pos, end) ?? fail();
    visit(box);
    pos = box.end;
  }
}

function neutralise(out: Uint8Array, box: Box, rename: boolean) {
  if (rename) out.set([0x66, 0x72, 0x65, 0x65], box.start + 4); // "free"
  out.fill(0, box.start + box.header, box.end);
}

/** Reads a full box's entry count and checks that `count` entries of `width` bytes fit. */
function fullBoxEntries(out: Uint8Array, box: Box, width: number): { first: number; count: number } {
  const p = box.start + box.header;
  if (p + 8 > box.end) fail();
  const count = u32be(out, p + 4);
  if (count * width > box.end - p - 8) fail();
  return { first: p + 8, count };
}

function newTrack(): Track {
  return { id: 0, handler: "", tkhd: null, entries: [], sampleSizes: null, stsc: null, chunks: [], video: null, metadata: false };
}

/** Side boxes, free space and boxes unknown to a strict container: zeroed (renamed free). True when it was one. */
function neutralised(out: Uint8Array, box: Box, parent: string): boolean {
  const unknown = MP4_STRICT_CONTAINERS.has(parent) && !MP4_KNOWN_CHILDREN.has(box.type);
  const free = box.type === "free" || box.type === "skip";
  if (!free && !unknown && !MP4_NEUTRALISE.has(box.type)) return false;
  neutralise(out, box, !free);
  return true;
}

function walkMp4Container(
  out: Uint8Array,
  start: number,
  end: number,
  level: number,
  state: Mp4State,
  track: Track | null,
  parent: string,
) {
  if (level > MAX_MP4_DEPTH) fail();
  mp4Children(out, start, end, (box) => {
    const p = box.start + box.header;
    if (neutralised(out, box, parent)) return;
    if (box.type === "trak") {
      const t = newTrack();
      state.tracks.push(t);
      walkMp4Container(out, p, box.end, level + 1, state, t, box.type);
    } else if (MP4_CONTAINERS.has(box.type)) walkMp4Container(out, p, box.end, level + 1, state, track, box.type);
    else if (box.type === "stco" || box.type === "co64") mp4ChunkOffsets(out, box, state, track);
    else if (box.type === "trex") mp4Trex(out, box, state);
    else if (track) mp4TrackBox(out, box, state, track, parent);
  });
}

/** tkhd, hdlr, stsd and the sample tables of one track. */
function mp4TrackBox(out: Uint8Array, box: Box, state: Mp4State, track: Track, parent: string) {
  const p = box.start + box.header;
  if (box.type === "tkhd") mp4Tkhd(out, box, track);
  else if (box.type === "hdlr" && parent === "mdia") {
    if (p + 12 > box.end) fail();
    track.handler = fourcc(out, p + 8);
  } else if (box.type === "stsd") mp4Stsd(out, box, track);
  else if (box.type === "stsz" || box.type === "stz2") mp4SampleSizes(out, box, state, track);
  else if (box.type === "stsc") {
    const { first, count } = fullBoxEntries(out, box, 12);
    track.stsc = { count, at: first };
  }
}

function mp4Stsd(out: Uint8Array, box: Box, track: Track) {
  const { first, count } = fullBoxEntries(out, box, 8);
  let q = first;
  for (let i = 0; i < count; i++) {
    const entry = readBox(out, q, box.end) ?? fail();
    // VisualSampleEntry: width and height at offset 24 of the payload (0 when too short to say).
    const visual = entry.end - entry.start >= entry.header + 28;
    const at = entry.start + entry.header;
    track.entries.push({ ...entry, width: visual ? u16be(out, at + 24) : 0, height: visual ? u16be(out, at + 26) : 0 });
    q = entry.end;
  }
}

/** stsz (a constant size, or one 32-bit size per sample) or stz2 (packed 4, 8 or 16-bit sizes). */
function mp4SampleSizes(out: Uint8Array, box: Box, state: Mp4State, track: Track) {
  const p = box.start + box.header;
  if (p + 12 > box.end) fail();
  const count = u32be(out, p + 8);
  const room = box.end - p - 12;
  if (box.type === "stsz") {
    const constant = u32be(out, p + 4);
    if (constant === 0 && count * 4 > room) fail();
    track.sampleSizes = { count, constant, at: p + 12, field: 32 };
  } else {
    const field = out[p + 7] as number;
    if ((field !== 4 && field !== 8 && field !== 16) || Math.ceil((count * field) / 8) > room) fail();
    track.sampleSizes = { count, constant: 0, at: p + 12, field };
  }
  countSamples(state, count);
}

function countSamples(state: Mp4State, count: number) {
  state.samples += count;
  if (state.samples > state.maxSamples) fail();
}

/** tkhd: track_ID, and the width and height in 16.16 fixed point at the end. */
function mp4Tkhd(out: Uint8Array, box: Box, track: Track) {
  const p = box.start + box.header;
  if (p + 1 > box.end) fail();
  const v1 = out[p] === 1;
  const at = v1 ? p + 88 : p + 76;
  if (at + 8 > box.end) fail();
  track.id = u32be(out, v1 ? p + 20 : p + 12);
  track.tkhd = [u32be(out, at) >>> 16, u32be(out, at + 4) >>> 16];
}

function mp4ChunkOffsets(out: Uint8Array, box: Box, state: Mp4State, track: Track | null) {
  const wide = box.type === "co64";
  const { first, count } = fullBoxEntries(out, box, wide ? 8 : 4);
  state.chunks += count;
  if (state.chunks > state.maxSamples) fail();
  for (let i = 0; i < count; i++) {
    const offset = wide ? u64be(out, first + i * 8) : u32be(out, first + i * 4);
    state.offsets.push(offset);
    track?.chunks.push(offset);
  }
}

/** trex: a track's defaults for fragments; only default_sample_size is needed to locate samples. */
function mp4Trex(out: Uint8Array, box: Box, state: Mp4State) {
  const p = box.start + box.header;
  if (p + 24 > box.end) fail();
  state.trexSizes.set(u32be(out, p + 4), u32be(out, p + 16));
}

// --- Video streams: the sample entry's configuration, and every sample's NAL units ---------------

/** Reads one SPS for its size; a stream that cannot be read is a damaged file. */
function readSps(nal: Uint8Array, hevc: boolean, sizes: Sizes) {
  try {
    const size = hevc ? hevcSpsSize(nal) : h264SpsSize(nal);
    sizes.add(size.width, size.height);
  } catch (e) {
    if (e instanceof MalformedStream) fail();
    throw e;
  }
}

const isSps = (header: number, hevc: boolean) => (hevc ? ((header >>> 1) & 0x3f) === 33 : (header & 0x1f) === 7);

/** One parameter set behind a 16-bit length at `at`, within `end`: returns where the next starts. */
function configUnit(out: Uint8Array, at: number, end: number, hevc: boolean, sizes: Sizes | null): number {
  if (at + 2 > end) fail();
  const length = u16be(out, at);
  if (at + 2 + length > end) fail();
  if (sizes) readSps(out.subarray(at + 2, at + 2 + length), hevc, sizes);
  return at + 2 + length;
}

/** avcC (ISO 14496-15 5.3.3.1): NAL length size, then each SPS. Returns the length size and the SPS count. */
function avcConfig(out: Uint8Array, box: Box, sizes: Sizes): [number, number] {
  const p = box.start + box.header;
  if (p + 6 > box.end) fail();
  const count = (out[p + 5] as number) & 0x1f;
  let q = p + 6;
  for (let i = 0; i < count; i++) q = configUnit(out, q, box.end, false, sizes);
  return [((out[p + 4] as number) & 3) + 1, count];
}

/** hvcC (ISO 14496-15 8.3.3.1): NAL length size, then arrays of parameter sets by NAL type. */
function hevcConfig(out: Uint8Array, box: Box, sizes: Sizes): [number, number] {
  const p = box.start + box.header;
  if (p + 23 > box.end) fail();
  let q = p + 23;
  let spsCount = 0;
  for (let a = 0; a < (out[p + 22] as number); a++) {
    if (q + 3 > box.end) fail();
    const sps = ((out[q] as number) & 0x3f) === 33;
    const count = u16be(out, q + 1);
    q += 3;
    for (let i = 0; i < count; i++) q = configUnit(out, q, box.end, true, sps ? sizes : null);
    if (sps) spsCount += count;
  }
  return [((out[p + 21] as number) & 3) + 1, spsCount];
}

/**
 * A video sample entry must be avc1 or avc3 with an avcC, or hvc1 or hev1 with an hvcC; every SPS in
 * it is read for its size. avc1 and hvc1 keep their parameter sets there, so need one SPS at least.
 */
function videoEntry(out: Uint8Array, entry: SampleEntry, sizes: Sizes): VideoStream {
  const hevc = MP4_HEVC_ENTRIES.has(entry.type);
  if (!hevc && !MP4_AVC_ENTRIES.has(entry.type)) fail();
  let config: Box | null = null;
  mp4Children(out, entry.start + entry.header + VISUAL_ENTRY_FIELDS, entry.end, (child) => {
    if (child.type === (hevc ? "hvcC" : "avcC")) config = child;
  });
  if (!config) fail();
  const [lengthSize, spsCount] = (hevc ? hevcConfig : avcConfig)(out, config, sizes);
  if (spsCount === 0 && (entry.type === "avc1" || entry.type === "hvc1")) fail();
  return { hevc, lengthSize };
}

/** A video stream: every one of its entries checked, and all of them read the same way. */
function videoStream(out: Uint8Array, entries: SampleEntry[], sizes: Sizes): VideoStream {
  let stream: VideoStream | null = null;
  for (const entry of entries) {
    const s = videoEntry(out, entry, sizes);
    if (stream && (stream.hevc !== s.hevc || stream.lengthSize !== s.lengthSize)) fail();
    stream = s;
  }
  return stream ?? fail();
}

/** A video sample is a run of NAL units behind their lengths: none may overrun it, and every SPS is read. */
function videoSample(out: Uint8Array, start: number, end: number, stream: VideoStream, sizes: Sizes) {
  let q = start;
  while (q < end) {
    if (q + stream.lengthSize > end) fail();
    let length = 0;
    for (let i = 0; i < stream.lengthSize; i++) length = length * 256 + (out[q + i] as number);
    q += stream.lengthSize;
    if (length > end - q) fail();
    if (length > 0 && isSps(out[q] as number, stream.hevc)) readSps(out.subarray(q, q + length), stream.hevc, sizes);
    q += length;
  }
}

// --- Where the samples are: sample tables and fragments ------------------------------------------

type Run = [start: number, end: number];

/** Sample `i`'s size from stsz or stz2. */
function sampleSize(out: Uint8Array, sizes: NonNullable<Track["sampleSizes"]>, i: number): number {
  if (sizes.field === 32) return sizes.constant !== 0 ? sizes.constant : u32be(out, sizes.at + i * 4);
  if (sizes.field === 16) return u16be(out, sizes.at + i * 2);
  if (sizes.field === 8) return out[sizes.at + i] as number;
  const byte = out[sizes.at + (i >>> 1)] as number;
  return i % 2 === 0 ? byte >>> 4 : byte & 0x0f;
}

/**
 * Where a track's samples lie, one run per chunk (a chunk's samples are contiguous): its offset and
 * the sum of its samples' sizes, with the first sample's index. Null when the tables do not agree,
 * or declare more sample bytes than the kept mdats hold. Work grows with the chunks and samples the
 * tables hold, never with what they declare beyond the file.
 */
function trackRuns(out: Uint8Array, t: Track, mdatBytes: number): [start: number, end: number, first: number][] | null {
  const sizes = t.sampleSizes;
  if (!sizes || sizes.count === 0) return [];
  if (!t.stsc || t.stsc.count === 0 || t.chunks.length === 0) return null;
  const runs: [number, number, number][] = [];
  let sample = 0;
  let total = 0;
  for (let e = 0; e < t.stsc.count; e++) {
    const firstChunk = u32be(out, t.stsc.at + e * 12);
    const perChunk = u32be(out, t.stsc.at + e * 12 + 4);
    const nextFirst = e + 1 < t.stsc.count ? u32be(out, t.stsc.at + (e + 1) * 12) : t.chunks.length + 1;
    if (firstChunk < 1 || nextFirst <= firstChunk || firstChunk > t.chunks.length) return null;
    for (let c = firstChunk; c < nextFirst && c <= t.chunks.length; c++) {
      if (perChunk > sizes.count - sample) return null;
      let length = 0;
      if (sizes.field === 32 && sizes.constant !== 0) length = sizes.constant * perChunk;
      else for (let k = 0; k < perChunk; k++) length += sampleSize(out, sizes, sample + k);
      total += length;
      if (total > mdatBytes) return null;
      const start = t.chunks[c - 1] as number;
      runs.push([start, start + length, sample]);
      sample += perChunk;
    }
  }
  return sample === sizes.count ? runs : null;
}

/** The index of the last run (sorted by start) starting at or before `at`, or -1. */
function lastStartingAtOrBefore(runs: readonly (readonly [number, number])[], at: number): number {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((runs[mid] as readonly [number, number])[0] <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Sorts runs and merges those that touch or overlap. */
function mergeRuns(runs: Run[]): Run[] {
  runs.sort((x, y) => x[0] - y[0]);
  const merged: Run[] = [];
  for (const [s, e] of runs) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

/** Everything one pass over the samples needs. */
interface SampleScan {
  out: Uint8Array;
  sizes: Sizes;
  /** The data of every kept mdat, in file order. */
  regions: Run[];
  /** Runs of samples that are kept: video, audio and other media, and metadata when allowed. */
  kept: Run[];
  /** Runs of metadata samples to zero (empty when metadata tracks are allowed). */
  metadata: Run[];
  allowMetadata: boolean;
}

const insideRegion = (regions: Run[], [s, e]: Run) => {
  const r = regions[lastStartingAtOrBefore(regions, s)];
  return r !== undefined && e <= r[1];
};

/**
 * One track's samples from its tables: media must lie in a kept mdat; metadata samples are zeroed
 * unless allowed; every kept video sample is read.
 */
function tableSamples(scan: SampleScan, t: Track, mdatBytes: number) {
  const runs = trackRuns(scan.out, t, mdatBytes) ?? fail();
  for (const [start, end, first] of runs) {
    if (end <= start) continue;
    if (t.metadata && !scan.allowMetadata) {
      scan.metadata.push([start, end]);
      continue;
    }
    const inside = insideRegion(scan.regions, [start, end]);
    if (!inside && (!t.metadata || t.video)) fail();
    scan.kept.push([start, end]);
    if (t.video && t.sampleSizes) videoChunk(scan, t.video, t.sampleSizes, start, end, first);
  }
}

/** The samples of one chunk of a video track, from sample `first` on, each read as NAL units. */
function videoChunk(
  scan: SampleScan,
  video: VideoStream,
  sizes: NonNullable<Track["sampleSizes"]>,
  start: number,
  end: number,
  first: number,
) {
  for (let at = start, i = first; at < end; i++) {
    const length = sampleSize(scan.out, sizes, i);
    videoSample(scan.out, at, at + length, video, scan.sizes);
    at += length;
  }
}

/** What a traf's tfhd says: the track, where its data starts, and the default sample size. */
interface FragmentTrack {
  track: Track;
  base: number;
  defaultSize: number | null;
}

/** tfhd (ISO 14496-12 8.8.7): track_ID, then the fields its flags announce. */
function readTfhd(out: Uint8Array, box: Box, moof: Box, state: Mp4State): FragmentTrack {
  const p = box.start + box.header;
  if (p + 8 > box.end) fail();
  const flags = u32be(out, p) & 0xffffff;
  const id = u32be(out, p + 4);
  // track_ID 0 is no track's (one without a tkhd has id 0 here).
  const track = (id !== 0 && state.tracks.find((t) => t.id === id)) || fail();
  let q = p + 8;
  const field = (bytes: number) => {
    if (q + bytes > box.end) fail();
    q += bytes;
    return q - bytes;
  };
  const base = flags & 0x1 ? u64be(out, field(8)) : moof.start;
  if (flags & 0x2) field(4); // sample_description_index
  if (flags & 0x8) field(4); // default_sample_duration
  const defaultSize = flags & 0x10 ? u32be(out, field(4)) : (state.trexSizes.get(id) ?? null);
  return { track, base, defaultSize };
}

/**
 * trun (ISO 14496-12 8.8.8): samples from data_offset past the base, or right after the previous
 * trun's. Every sample must lie inside the mdat after the moof. Returns where the next trun starts.
 */
function readTrun(scan: SampleScan, state: Mp4State, box: Box, f: FragmentTrack, from: number, mdat: Run | null): number {
  const { out } = scan;
  const p = box.start + box.header;
  if (p + 8 > box.end) fail();
  const flags = u32be(out, p) & 0xffffff;
  const count = u32be(out, p + 4);
  let q = p + 8;
  let at = from;
  if (flags & 0x1) {
    if (q + 4 > box.end) fail();
    at = f.base + (u32be(out, q) | 0);
    q += 4;
  }
  if (flags & 0x4) q += 4; // first_sample_flags
  const sizeAt = flags & 0x100 ? 4 : 0;
  const width = 4 * [0x100, 0x200, 0x400, 0x800].filter((bit) => flags & bit).length;
  if (q > box.end || count * width > box.end - q) fail();
  countSamples(state, count);
  for (let i = 0; i < count; i++) {
    const length = flags & 0x200 ? u32be(out, q + i * width + sizeAt) : (f.defaultSize ?? fail());
    if (!mdat || at < mdat[0] || at + length > mdat[1]) fail();
    fragmentSample(scan, f.track, at, at + length);
    at += length;
  }
  return at;
}

function fragmentSample(scan: SampleScan, track: Track, start: number, end: number) {
  if (end <= start) return;
  const runs = track.metadata && !scan.allowMetadata ? scan.metadata : scan.kept;
  const last = runs[runs.length - 1];
  if (last && last[1] === start) last[1] = end;
  else runs.push([start, end]);
  if (track.video) videoSample(scan.out, start, end, track.video, scan.sizes);
}

/** A moof's trafs, whose samples must lie in `mdat`, the box right after it. */
function fragmentSamples(scan: SampleScan, state: Mp4State, moof: Box, mdat: Run | null) {
  mp4Children(scan.out, moof.start + moof.header, moof.end, (traf) => {
    if (traf.type !== "traf") return;
    let tfhd: FragmentTrack | null = null;
    let next = 0;
    mp4Children(scan.out, traf.start + traf.header, traf.end, (box) => {
      if (box.type === "tfhd") {
        tfhd = readTfhd(scan.out, box, moof, state);
        next = tfhd.base;
      } else if (box.type === "trun") next = readTrun(scan, state, box, tfhd ?? fail(), next, mdat);
    });
  });
}

/**
 * Zeroes every byte of the kept mdats that no kept sample covers: whatever was hidden between or
 * after the samples (a ZIP, a dashcam's GPS records), and the metadata samples.
 */
function zeroUncovered(out: Uint8Array, regions: Run[], kept: Run[]) {
  const covered = mergeRuns(kept);
  let i = 0;
  for (const [s, e] of regions) {
    let at = s;
    while (i < covered.length && (covered[i] as Run)[0] < e) {
      const [cs, ce] = covered[i] as Run;
      if (cs > at) out.fill(0, at, cs);
      at = Math.max(at, ce);
      if (ce > e) break; // it runs on into the next region
      i++;
    }
    if (at < e) out.fill(0, at, e);
  }
}

/**
 * Metadata samples can be zeroed when every one lies inside a kept mdat and none overlaps a kept
 * sample (zeroing it would damage the video, keeping it would keep the GPS).
 */
function metadataZeroable(scan: SampleScan, fragmented: boolean): boolean {
  if (fragmented && scan.metadata.length > 0) return false; // fragment samples are not checked against each other
  const kept = mergeRuns([...scan.kept]);
  return scan.metadata.every((r) => {
    if (!insideRegion(scan.regions, r)) return false;
    const before = kept[lastStartingAtOrBefore(kept, r[1] - 1)];
    return !before || before[1] <= r[0];
  });
}

function mp4TopLevel(b: Uint8Array): { boxes: Box[]; end: number } {
  const boxes: Box[] = [];
  let pos = 0;
  while (pos + 8 <= b.length) {
    // Something that is not a known top-level box is where the file ends: cut it off.
    if (!MP4_TOP.has(fourcc(b, pos + 4))) break;
    const box = readBox(b, pos, b.length) ?? fail();
    // ftyp and styp hold brands, and nothing else can ride in them.
    if ((box.type === "ftyp" || box.type === "styp") && box.end - box.start - box.header > MAX_BRANDS_PAYLOAD) fail();
    boxes.push(box);
    pos = box.end;
  }
  if (boxes[0]?.type !== "ftyp" || !boxes.some((x) => x.type === "moov")) fail();
  return { boxes, end: pos };
}

/** An mdat is kept when a chunk offset points into it, or when it follows a fragment's moof; others become free. */
function keptMdats(out: Uint8Array, boxes: Box[], offsets: number[]): Run[] {
  offsets.sort((x, y) => x - y);
  const regions: Run[] = [];
  boxes.forEach((box, i) => {
    if (box.type !== "mdat") return;
    const data = box.start + box.header;
    let lo = 0;
    let hi = offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((offsets[mid] as number) < data) lo = mid + 1;
      else hi = mid;
    }
    const referenced = boxes[i - 1]?.type === "moof" || (lo < offsets.length && (offsets[lo] as number) < box.end);
    if (referenced) regions.push([data, box.end]);
    else neutralise(out, box, true);
  });
  return regions;
}

/** A video track must say how big it is, in tkhd and in its sample entry (what decoders use), and be H.264 or HEVC. */
function videoTrack(out: Uint8Array, t: Track, sizes: Sizes): VideoStream {
  if (!t.tkhd || t.tkhd[0] === 0 || t.tkhd[1] === 0 || t.entries.length === 0) fail();
  for (const e of t.entries) {
    if (e.width === 0 || e.height === 0) fail();
    if (!MP4_VISUAL_ENTRIES.has(e.type)) sizes.add(e.width, e.height);
  }
  return videoStream(out, t.entries, sizes);
}

/**
 * A vide track's stream; for any other track, the stream its picture sample entries describe, if
 * any: a decoder takes the codec from the entry, whatever the handler (ffmpeg makes any non-audio
 * track with an avc1 entry a video stream), so those are checked the same.
 */
function trackVideo(out: Uint8Array, t: Track, sizes: Sizes): VideoStream | null {
  if (t.handler === "vide") return videoTrack(out, t, sizes);
  const pictures = t.entries.filter((e) => MP4_VISUAL_ENTRIES.has(e.type));
  return pictures.length > 0 ? videoStream(out, pictures, sizes) : null;
}

/** Sizes from tkhd and every picture sample entry; a video track must state both, and its stream is checked. */
function mp4Tracks(out: Uint8Array, tracks: Track[], sizes: Sizes) {
  let videoTracks = 0;
  for (const t of tracks) {
    t.metadata = MP4_METADATA_HANDLERS.has(t.handler) || t.entries.some((e) => MP4_METADATA_ENTRIES.has(e.type));
    if (t.tkhd && t.tkhd[0] > 0 && t.tkhd[1] > 0) sizes.add(t.tkhd[0], t.tkhd[1]);
    // Every picture sample entry is checked, whatever the track's handler says.
    for (const e of t.entries) if (MP4_VISUAL_ENTRIES.has(e.type) && e.width > 0 && e.height > 0) sizes.add(e.width, e.height);
    if (t.handler === "vide") videoTracks++;
    t.video = trackVideo(out, t, sizes);
  }
  if (videoTracks === 0) noVideo();
}

function parseMp4(b: Uint8Array, options: SanitizeOptions, limits: SanitizeLimits): Parsed {
  const { boxes, end } = mp4TopLevel(b);
  const out = Uint8Array.from(b.subarray(0, end));
  const state: Mp4State = { tracks: [], offsets: [], samples: 0, chunks: 0, maxSamples: limits.maxVideoSamples, trexSizes: new Map() };
  for (const box of boxes) {
    if (MP4_NEUTRALISE.has(box.type)) neutralise(out, box, true);
    else if (box.type === "free" || box.type === "skip") neutralise(out, box, false);
    else if (MP4_CONTAINERS.has(box.type)) walkMp4Container(out, box.start + box.header, box.end, 1, state, null, box.type);
  }
  const regions = keptMdats(out, boxes, state.offsets);
  const sizes = new Sizes();
  mp4Tracks(out, state.tracks, sizes);
  const allowMetadata = options.allowMetadataTracks === true;
  const scan: SampleScan = { out, sizes, regions, kept: [], metadata: [], allowMetadata };
  const mdatBytes = regions.reduce((n, [s, e]) => n + (e - s), 0);
  for (const t of state.tracks) tableSamples(scan, t, mdatBytes);
  boxes.forEach((box, i) => {
    const next = boxes[i + 1];
    if (box.type === "moof") fragmentSamples(scan, state, box, next?.type === "mdat" ? [next.start + next.header, next.end] : null);
  });
  // GPS and sensor readings live in the metadata tracks' samples: zero them, or refuse the file.
  const hasMetadata = state.tracks.some((t) => t.metadata);
  const fragmented = boxes.some((x) => x.type === "moof");
  const metadataTrack = hasMetadata && !allowMetadata && !metadataZeroable(scan, fragmented);
  if (!metadataTrack) zeroUncovered(out, regions, scan.kept);
  return { bytes: out, sizes, frames: 1, metadataTrack };
}

// ---------------------------------------------------------------------------------------------
// WebM (EBML): cut to the Segment's size, or, for an unknown-size Segment (what browsers record),
// after the last element that belongs to it; replace Tags, Attachments, Chapters and Cues, and any
// element a player does not need inside Info, Tracks, a TrackEntry, Video, Audio or a BlockGroup,
// with Void elements of the same length. Only DocType "webm" with VP8 or VP9 video and Opus or Vorbis audio:
// every video frame's own size is checked, because a decoder allocates what the frame declares,
// whatever the track says.

const EBML_HEADER = 0x1a45dfa3;
const DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const CLUSTER = 0x1f43b675;
const TRACKS = 0x1654ae6b;
const TAGS = 0x1254c367;
const ATTACHMENTS = 0x1941a469;
const CHAPTERS = 0x1043a770;
const CUES = 0x1c53bb6b;
const VOID = 0xec;
const CRC32 = 0xbf;
/** EBMLVersion, EBMLReadVersion, EBMLMaxIDLength, EBMLMaxSizeLength, DocType, DocTypeVersion, DocTypeReadVersion, Void, CRC-32. */
const EBML_HEADER_CHILDREN = new Set([0x4286, 0x42f7, 0x42f2, 0x42f3, DOC_TYPE, 0x4287, 0x4285, VOID, CRC32]);
const SEGMENT_CHILDREN = new Set([SEEK_HEAD, 0x1549a966, TRACKS, CLUSTER, CUES, ATTACHMENTS, CHAPTERS, TAGS, VOID, CRC32]);
/** Timestamp, Position, PrevSize, SimpleBlock, BlockGroup, EncryptedBlock, SilentTracks, Void, CRC-32. */
const CLUSTER_CHILDREN = new Set([0xe7, 0xa7, 0xab, 0xa3, 0xa0, 0xaf, 0x5854, VOID, CRC32]);
const SEEK = 0x4dbb;
/** SeekID (an element id, at most 4 bytes) and SeekPosition (at most 8 bytes). */
const SEEK_FIELDS = new Map([
  [0x53ab, 4],
  [0x53ac, 8],
]);
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const ENCRYPTED_BLOCK = 0xaf;

interface Element {
  id: number;
  start: number;
  data: number;
  /** null when the size is "unknown" (all ones). */
  end: number | null;
}

type KnownElement = Element & { end: number };

/** The element at `pos`, or null when its id or size cannot be read within `limit`. */
function readElement(b: Uint8Array, pos: number, limit: number): Element | null {
  if (pos >= limit) return null;
  const first = b[pos] as number;
  const idLength = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0;
  if (idLength === 0 || pos + idLength >= limit) return null;
  let id = 0;
  for (let i = 0; i < idLength; i++) id = id * 256 + (b[pos + i] as number);
  const s = pos + idLength;
  const lead = b[s] as number;
  if (lead === 0) return null;
  let sizeLength = 1;
  while (!(lead & (0x80 >> (sizeLength - 1)))) sizeLength++;
  if (s + sizeLength > limit) return null;
  let value = lead & (0xff >> sizeLength);
  let allOnes = value === 0xff >> sizeLength;
  for (let i = 1; i < sizeLength; i++) {
    const byte = b[s + i] as number;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  const data = s + sizeLength;
  if (allOnes) return { id, start: pos, data, end: null };
  return { id, start: pos, data, end: data + value };
}

const INFO = 0x1549a966;
const TITLE = 0x7ba9;
const DATE_UTC = 0x4461;
const TRACK_ENTRY = 0xae;
const TRACK_NUMBER = 0xd7;
const TRACK_TYPE = 0x83;
const CODEC_ID = 0x86;
const CONTENT_ENCODINGS = 0x6d80;
const VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;
const AUDIO = 0xe1;
const MUXING_APP = 0x4d80;
const WRITING_APP = 0x5741;
/** TimestampScale, Duration, MuxingApp, WritingApp, Title, DateUTC: the rest of Info is voided. */
const INFO_CHILDREN = new Set([0x2ad7b1, 0x4489, MUXING_APP, WRITING_APP, TITLE, DATE_UTC]);
/** A muxer name is kept, so it may be no longer than a real one. */
const MAX_MUXER_NAME = 64;
/**
 * What a player needs from a TrackEntry: number, UID, type, flags, caches, durations, languages,
 * codec, its private data, delay and pre-roll, Video, Audio, ContentEncodings (refused). The rest
 * (Name, CodecName, BlockAdditionMapping, TrackOperation...) is voided.
 */
const TRACK_ENTRY_CHILDREN = new Set([
  ...[TRACK_NUMBER, 0x73c5, TRACK_TYPE, 0xb9, 0x88, 0x55aa, 0x55ab, 0x55ac, 0x55ad, 0x55ae, 0x55af, 0x9c, 0x6de7, 0x6df8],
  ...[0x23e383, 0x234e7a, 0x55ee, 0x22b59c, 0x22b59d, CODEC_ID, 0x63a2, 0x56aa, 0x56bb, VIDEO, AUDIO, CONTENT_ENCODINGS],
]);
/** Interlacing, stereo, alpha, pixel and display sizes, crop, colour, projection, frame rate. */
const VIDEO_CHILDREN = new Set([
  ...[0x9a, 0x9d, 0x53b8, 0x53c0, PIXEL_WIDTH, PIXEL_HEIGHT, 0x54aa, 0x54bb, 0x54cc, 0x54dd, 0x54b0, 0x54ba, 0x54b2, 0x54b3],
  ...[0x2eb524, 0x2fb523, 0x2383e3, 0x55b0, 0x7670],
]);
/** Sampling frequencies, channels, bit depth, emphasis. */
const AUDIO_CHILDREN = new Set([0xb5, 0x78b5, 0x9f, 0x6264, 0x52f1]);
/** Block, BlockDuration, ReferencePriority, ReferenceBlock, DiscardPadding: BlockAdditions and the rest are voided. */
const BLOCK_GROUP_CHILDREN = new Set([0xa1, 0x9b, 0xfa, 0xfb, 0x75a2]);
/** Track numbers past this are refused: every implementation reads them exactly. */
const MAX_TRACK_NUMBER = 0xffffffff;
const VIDEO_CODECS = new Set(["V_VP8", "V_VP9"]);
const AUDIO_CODECS = new Set(["A_OPUS", "A_VORBIS"]);

/** Visits the children of a known-size element; any child that does not fit is malformed. */
function webmChildren(b: Uint8Array, parent: Element, visit: (e: KnownElement) => void) {
  const end = parent.end as number;
  let p = parent.data;
  while (p < end) {
    const e = readElement(b, p, end);
    if (!e || e.end === null || e.end > end) fail();
    visit(e as KnownElement);
    p = e.end;
  }
}

/** An EBML unsigned integer: at most 8 bytes, read without wrapping. */
function webmUint(b: Uint8Array, e: KnownElement): number {
  if (e.end - e.data > 8) fail();
  let v = 0;
  for (let i = e.data; i < e.end; i++) v = v * 256 + (b[i] as number);
  return v;
}

/** A short EBML string (DocType, CodecID) without its zero padding; anything over 32 bytes is none we accept. */
function webmString(b: Uint8Array, e: KnownElement): string {
  if (e.end - e.data > 32) return "";
  let end = e.end;
  while (end > e.data && b[end - 1] === 0) end--;
  return String.fromCharCode(...b.subarray(e.data, end));
}

/** A track a block may name: video frames are checked, audio frames are not. */
interface WebmTrack {
  video: boolean;
  codec: string;
}

interface WebmState {
  sizes: Sizes;
  /** Elements whose content is zeroed, length kept: Void, Info Title and DateUTC. */
  zero: Element[];
  /** Elements replaced with a Void of the same length: Tags, Attachments and Chapters. */
  voided: Element[];
  /** The tracks by TrackNumber, once Tracks has been read: a block before then is malformed. */
  tracks: Map<number, WebmTrack> | null;
  videoTracks: number;
}

/**
 * Visits the children of `parent` a player needs (`known`); zeroes Voids, keeps CRC-32s, and
 * replaces anything else with a Void of the same length.
 */
function webmKnownChildren(b: Uint8Array, parent: Element, known: Set<number>, s: WebmState, visit: (c: KnownElement) => void) {
  webmChildren(b, parent, (c) => {
    if (c.id === VOID) s.zero.push(c);
    else if (c.id === CRC32) return;
    else if (known.has(c.id)) visit(c);
    else s.voided.push(c);
  });
}

/** The EBML header holds its known fields and nothing else, and says DocType "webm" (not Matroska). */
function webmHeader(b: Uint8Array, header: Element, zero: Element[]) {
  let docType = "";
  const seen = new Set<number>();
  webmChildren(b, header, (c) => {
    if (!EBML_HEADER_CHILDREN.has(c.id)) fail();
    if (c.id === VOID) zero.push(c);
    else if (c.id === CRC32) return;
    // Each field once: a second DocType must not override the first.
    else if (seen.has(c.id)) fail();
    seen.add(c.id);
    if (c.id === DOC_TYPE) docType = webmString(b, c);
  });
  if (docType !== "webm") fail();
}

/** A SeekHead holds Seek entries of a SeekID and a SeekPosition, and nothing else. */
function webmSeekHead(b: Uint8Array, seekHead: Element, zero: Element[]) {
  webmChildren(b, seekHead, (seek) => {
    if (seek.id === VOID) zero.push(seek);
    else if (seek.id !== SEEK && seek.id !== CRC32) fail();
    if (seek.id !== SEEK) return;
    webmChildren(b, seek, (field) => {
      if (field.id === VOID) zero.push(field);
      else if (field.id !== CRC32 && !(field.end - field.data <= (SEEK_FIELDS.get(field.id) ?? -1))) fail();
    });
  });
}

/**
 * Reads Tracks: every TrackEntry is a video track (TrackType 1 or a Video element) in VP8 or VP9,
 * with a non-zero PixelWidth and PixelHeight, or an audio track in Opus or Vorbis; none may have
 * ContentEncodings (compressed or encrypted frames would hide their headers).
 */
function webmTracks(b: Uint8Array, tracks: Element, s: WebmState) {
  if (s.tracks) fail();
  const declared = new Map<number, WebmTrack>();
  webmKnownChildren(b, tracks, new Set([TRACK_ENTRY]), s, (entry) => {
    const { number, track } = webmTrackEntry(b, entry, s);
    if (number === 0 || number > MAX_TRACK_NUMBER || declared.has(number)) fail();
    declared.set(number, track);
  });
  s.tracks = declared;
}

function webmTrackEntry(b: Uint8Array, entry: Element, s: WebmState): { number: number; track: WebmTrack } {
  let type = 0;
  let number = 0;
  let codec = "";
  let video: KnownElement | null = null;
  webmKnownChildren(b, entry, TRACK_ENTRY_CHILDREN, s, (c) => {
    if (c.id === TRACK_TYPE) type = webmUint(b, c);
    else if (c.id === TRACK_NUMBER) number = webmUint(b, c);
    else if (c.id === CODEC_ID) codec = webmString(b, c);
    else if (c.id === VIDEO) video = c;
    else if (c.id === CONTENT_ENCODINGS) fail();
    else if (c.id === AUDIO) webmKnownChildren(b, c, AUDIO_CHILDREN, s, () => {});
  });
  const isVideo = type === 1 || video !== null;
  if (!(isVideo ? VIDEO_CODECS : AUDIO_CODECS).has(codec)) fail();
  if (isVideo) {
    s.videoTracks++;
    if (!video) fail();
    webmVideoSize(b, video, s);
  }
  return { number, track: { video: isVideo, codec } };
}

function webmVideoSize(b: Uint8Array, video: Element, s: WebmState) {
  let w = 0;
  let h = 0;
  webmKnownChildren(b, video, VIDEO_CHILDREN, s, (field) => {
    if (field.id === PIXEL_WIDTH) w = webmUint(b, field);
    else if (field.id === PIXEL_HEIGHT) h = webmUint(b, field);
  });
  if (w === 0 || h === 0) fail();
  s.sizes.add(w, h);
}

/** A block's track number: an EBML variable-size integer, marker bit removed. Returns [number, bytes]. */
function webmTrackNumber(b: Uint8Array, at: number, end: number): [number, number] {
  const lead = b[at] as number;
  if (at >= end || lead === 0) fail();
  let length = 1;
  while (!(lead & (0x80 >> (length - 1)))) length++;
  if (at + length > end) fail();
  let value = lead & (0xff >> length);
  for (let i = 1; i < length; i++) value = value * 256 + (b[at + i] as number);
  return [value, length];
}

/**
 * A SimpleBlock or a BlockGroup's Block: track number, 2-byte timecode, flags, then the frame. The
 * track must be declared; a video frame is never laced, and the size it declares is checked.
 */
function webmBlock(b: Uint8Array, block: KnownElement, s: WebmState) {
  if (!s.tracks) fail();
  const [number, length] = webmTrackNumber(b, block.data, block.end);
  const flags = block.data + length + 2;
  if (flags >= block.end) fail();
  const track = s.tracks.get(number);
  if (!track) fail();
  if (!track.video) return;
  if ((((b[flags] as number) >> 1) & 3) !== 0) fail();
  const frame = b.subarray(flags + 1, block.end);
  try {
    if (track.codec === "V_VP8") {
      const size = vp8FrameSize(frame);
      if (size) s.sizes.add(size.width, size.height);
    } else {
      for (const size of vp9FrameSizes(frame)) s.sizes.add(size.width, size.height);
    }
  } catch (e) {
    if (e instanceof MalformedStream) fail();
    throw e;
  }
}

function webmClusterChild(b: Uint8Array, c: KnownElement, s: WebmState) {
  if (c.id === VOID) s.zero.push(c);
  else if (c.id === SIMPLE_BLOCK) webmBlock(b, c, s);
  else if (c.id === ENCRYPTED_BLOCK) fail();
  else if (c.id === BLOCK_GROUP) {
    webmKnownChildren(b, c, BLOCK_GROUP_CHILDREN, s, (g) => {
      if (g.id === BLOCK) webmBlock(b, g, s);
    });
  }
}

/** Info: Title and DateUTC zeroed, muxer names kept but short, everything a player does not need voided. */
function webmInfo(b: Uint8Array, info: Element, s: WebmState) {
  webmKnownChildren(b, info, INFO_CHILDREN, s, (c) => {
    if (c.id === TITLE || c.id === DATE_UTC) s.zero.push(c);
    else if ((c.id === MUXING_APP || c.id === WRITING_APP) && c.end - c.data > MAX_MUXER_NAME) fail();
  });
}

function webmSegmentChild(b: Uint8Array, e: KnownElement, s: WebmState) {
  if (e.id === TAGS || e.id === ATTACHMENTS || e.id === CHAPTERS || e.id === CUES) s.voided.push(e);
  else if (e.id === VOID) s.zero.push(e);
  else if (e.id === TRACKS) webmTracks(b, e, s);
  else if (e.id === SEEK_HEAD) webmSeekHead(b, e, s.zero);
  else if (e.id === INFO) webmInfo(b, e, s);
  else if (e.id === CLUSTER) webmChildren(b, e, (c) => webmClusterChild(b, c, s));
}

/** A Void element exactly `length` bytes long (at least 2). */
function voidElement(length: number): Uint8Array {
  const out = new Uint8Array(length);
  out[0] = VOID;
  const width = Math.min(8, length - 1);
  let n = length - 1 - width;
  for (let i = width; i >= 1; i--) {
    out[i] = n & 0xff;
    n = Math.floor(n / 256);
  }
  out[1] = (out[1] as number) | (0x80 >> (width - 1));
  return out;
}

function parseWebm(b: Uint8Array): Parsed {
  const h = readElement(b, 0, b.length);
  if (!h || h.id !== EBML_HEADER || h.end === null || h.end > b.length) fail();
  const s: WebmState = { sizes: new Sizes(), zero: [], voided: [], tracks: null, videoTracks: 0 };
  webmHeader(b, h, s.zero);
  const seg = readElement(b, h.end, b.length);
  if (!seg || seg.id !== SEGMENT) fail();
  const known = seg.end !== null;
  if (known && (seg.end as number) > b.length) fail();
  const limit = known ? (seg.end as number) : b.length;
  let pos = seg.data;
  let cut = limit;
  // In an unknown-size Segment, the first thing that does not belong to it is where the file ends.
  const stray = () => {
    if (known) fail();
    cut = pos;
  };
  outer: while (pos < limit) {
    const e = readElement(b, pos, limit);
    if (!e || !SEGMENT_CHILDREN.has(e.id)) {
      stray();
      break;
    }
    if (e.end === null) {
      // Only a Cluster may have an unknown size: it ends at the first element that is not its child.
      if (e.id !== CLUSTER) fail();
      let q = e.data;
      while (q < limit) {
        const child = readElement(b, q, limit);
        if (!child) {
          pos = q;
          stray();
          break outer;
        }
        if (!CLUSTER_CHILDREN.has(child.id)) break;
        if (child.end === null || child.end > limit) fail();
        webmClusterChild(b, child as KnownElement, s);
        q = child.end as number;
      }
      pos = q;
      continue;
    }
    if (e.end > limit) fail();
    webmSegmentChild(b, e as KnownElement, s);
    pos = e.end;
  }
  if (pos >= limit) cut = limit;
  if (s.videoTracks === 0) noVideo();
  const out = Uint8Array.from(b.subarray(0, cut));
  for (const e of s.zero) out.fill(0, e.data, e.end as number);
  for (const e of s.voided) out.set(voidElement((e.end as number) - e.start), e.start);
  return { bytes: out, sizes: s.sizes, frames: 1 };
}

// ---------------------------------------------------------------------------------------------

type SanitizeLimits = Pick<Limits, "maxDimension" | "maxPixels" | "maxFrames" | "maxAnimationPixels" | "maxVideoSamples">;

const PARSERS: Record<FileKind, (bytes: Uint8Array, options: SanitizeOptions, limits: SanitizeLimits) => Parsed> = {
  png: parsePng,
  jpeg: parseJpeg,
  gif: parseGif,
  webp: parseWebp,
  mp4: parseMp4,
  webm: parseWebm,
};

/**
 * Cuts trailing data, strips metadata and checks the declared dimensions of a file whose kind was
 * already sniffed. Pure and deterministic: the same input always gives the same bytes, in every
 * implementation.
 *
 * @experimental
 */
export function sanitizeStructure(
  kind: FileKind,
  bytes: Uint8Array,
  limits: SanitizeLimits,
  options: SanitizeOptions = {},
): SanitizeResult {
  let parsed: Parsed;
  try {
    parsed = PARSERS[kind](bytes, options, limits);
  } catch (error) {
    if (error instanceof Malformed) return { ok: false, error: "file.malformed" };
    if (error instanceof NoVideo) return { ok: false, error: "file.noVideo" };
    throw error;
  }
  if (parsed.metadataTrack && !options.allowMetadataTracks) return { ok: false, error: "file.metadataTrack" };
  if (!options.skipDimensionLimits) {
    // Any declared size over a limit: the longest side and the largest area say it.
    if (parsed.sizes.maxSide > limits.maxDimension || parsed.sizes.maxArea > limits.maxPixels)
      return { ok: false, error: "file.dimensionsTooLarge" };
    if (parsed.frames > limits.maxFrames) return { ok: false, error: "file.tooManyFrames" };
    // Every frame is decoded at the canvas size: bound the total before anything decodes.
    const [canvasWidth, canvasHeight] = parsed.sizes.first ?? [0, 0];
    if (parsed.frames > 1 && parsed.frames * canvasWidth * canvasHeight > limits.maxAnimationPixels)
      return { ok: false, error: "file.animationTooLarge" };
  }
  const [width, height] = parsed.sizes.first ?? [0, 0];
  return { ok: true, bytes: parsed.bytes, width, height, frames: parsed.frames };
}
