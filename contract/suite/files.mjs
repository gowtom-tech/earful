// Sample files for the contract suite: the leading bytes of each kind, padded to a size.
const enc = (s) => [...new TextEncoder().encode(s)];

const HEADS = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpeg: [0xff, 0xd8, 0xff, 0xe0],
  gif: enc("GIF89a"),
  webp: [...enc("RIFF"), 0, 0, 0, 0, ...enc("WEBPVP8 ")],
  webm: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, ...enc("webm")],
  mp4: [0, 0, 0, 0x20, ...enc("ftypisom"), 0, 0, 2, 0],
  quicktime: [0, 0, 0, 0x14, ...enc("ftypqt  "), 0, 0, 2, 0],
  heic: [0, 0, 0, 0x18, ...enc("ftypheic"), 0, 0, 0, 0],
  mkv: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, ...enc("matroska")],
  svg: enc("<svg xmlns='http://www.w3.org/2000/svg'/>"),
};

export const MiB = 1024 * 1024;

/** A file of `kind` that is `size` bytes long. */
export function sample(kind, size = 256) {
  const head = HEADS[kind];
  if (!head) throw new Error(`unknown sample kind ${kind}`);
  const bytes = new Uint8Array(Math.max(size, head.length));
  bytes.set(head);
  for (let i = head.length; i < bytes.length; i++) bytes[i] = i % 251;
  return bytes;
}
