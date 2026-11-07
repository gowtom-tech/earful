/**
 * Tells a file's type from its leading bytes. The declared Content-Type and the file name are
 * whatever the sender says, so neither is ever consulted.
 */

export type FileKind = "png" | "jpeg" | "gif" | "webp" | "webm" | "mp4";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const EBML = [0x1a, 0x45, 0xdf, 0xa3];

/** ISO base media major brands that are video. HEIC/AVIF pictures and M4A audio are not. */
const VIDEO_BRANDS = new Set([
  "isom",
  "iso2",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "qt  ",
  "M4V ",
  "dash",
  "3gp4",
  "3gp5",
  "MSNV",
]);

function startsWith(bytes: Uint8Array, prefix: readonly number[], at = 0): boolean {
  if (bytes.length < at + prefix.length) return false;
  return prefix.every((b, i) => bytes[at + i] === b);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  if (bytes.length < start + length) return "";
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function containsAscii(bytes: Uint8Array, needle: string, within: number): boolean {
  const end = Math.min(bytes.length, within) - needle.length;
  for (let i = 0; i <= end; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

/** The kind of file these bytes start, or null when it is none of the accepted kinds. */
export function sniffFile(head: Uint8Array): FileKind | null {
  if (startsWith(head, PNG)) return "png";
  if (startsWith(head, JPEG)) return "jpeg";
  const six = ascii(head, 0, 6);
  if (six === "GIF87a" || six === "GIF89a") return "gif";
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") return "webp";
  // WebM is Matroska with DocType "webm"; plain Matroska (.mkv) is refused.
  if (startsWith(head, EBML) && containsAscii(head, "webm", 64)) return "webm";
  if (ascii(head, 4, 4) === "ftyp" && VIDEO_BRANDS.has(ascii(head, 8, 4))) return "mp4";
  return null;
}

const CONTENT_TYPES: Record<FileKind, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  webm: "video/webm",
  mp4: "video/mp4",
};

export const contentTypeOf = (kind: FileKind): string => CONTENT_TYPES[kind];
export const extensionOf = (kind: FileKind): string => (kind === "jpeg" ? "jpg" : kind);
export const isVideo = (kind: FileKind): boolean => kind === "webm" || kind === "mp4";
