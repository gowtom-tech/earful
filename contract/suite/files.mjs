// Sample files for the contract suite. Accepted kinds are structurally valid (a 1x1 picture or an
// empty video, padded inside its pixel data) so a server's sanitizer leaves them byte for byte; the
// same bytes as sampleFile() in @earful-dev/core/testing and SampleFiles in Earful.Core.
const enc = (s) => [...new TextEncoder().encode(s)];

/** Leading bytes of kinds every server must refuse, padded to a size. */
const REFUSED = {
  heic: [0, 0, 0, 0x18, ...enc("ftypheic"), 0, 0, 0, 0],
  mkv: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, ...enc("matroska")],
  svg: enc("<svg xmlns='http://www.w3.org/2000/svg'/>"),
};

export const MiB = 1024 * 1024;

const MIN = { png: 57, jpeg: 45, gif: 26, webp: 30, webm: 61, mp4: 339, quicktime: 339 };

/** A file of `kind` that is `size` bytes long (WebP sizes must be even: RIFF files always are). */
export function sample(kind, wanted = 512) {
  const size = Math.floor(wanted);
  if (REFUSED[kind]) {
    const head = REFUSED[kind];
    const bytes = new Uint8Array(Math.max(size, head.length));
    bytes.set(head);
    for (let i = head.length; i < bytes.length; i++) bytes[i] = i % 251;
    return bytes;
  }
  const min = MIN[kind];
  if (min === undefined) throw new Error(`unknown sample kind ${kind}`);
  if (size < min || (kind === "gif" && size === min + 1) || (kind === "webp" && size % 2 === 1)) {
    throw new Error(`cannot build a ${kind} sample of ${size} bytes`);
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  const ascii = (text, at) => out.set(enc(text), at);
  const fill = (from, to) => {
    for (let i = from; i < to; i++) out[i] = i % 251;
  };
  switch (kind) {
    case "png":
      out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
      ascii("IHDR", 12);
      out.set([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0], 16);
      view.setUint32(33, size - 57);
      ascii("IDAT", 37);
      fill(41, size - 16);
      ascii("IEND", size - 8);
      out.set([0xae, 0x42, 0x60, 0x82], size - 4);
      break;
    case "jpeg":
      out.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
      out.set([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00], 20);
      out.set([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00], 33);
      fill(43, size - 2);
      out.set([0xff, 0xd9], size - 2);
      break;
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
    case "webp":
      ascii("RIFF", 0);
      view.setUint32(4, size - 8, true);
      ascii("WEBPVP8 ", 8);
      view.setUint32(16, size - 20, true);
      out.set([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 1, 0, 1, 0], 20);
      fill(30, size);
      break;
    case "webm":
      out.set([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]);
      ascii("webm", 8);
      out.set([0x18, 0x53, 0x80, 0x67, 0x01], 12);
      view.setUint32(20, size - 24);
      // Tracks: one 1x1 video track, number 1, V_VP8 (a server refuses any other codec).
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
    case "mp4":
    case "quicktime": {
      const box = (at, length, type) => {
        view.setUint32(at, length);
        ascii(type, at + 4);
      };
      box(0, 20, "ftyp");
      ascii(kind === "mp4" ? "isom" : "qt  ", 8);
      view.setUint32(12, 0x200);
      ascii("isom", 16);
      box(20, 310, "moov");
      box(28, 302, "trak");
      box(36, 92, "tkhd");
      out[47] = 3;
      for (const [at, v] of [
        [84, 0x10000],
        [100, 0x10000],
        [116, 0x40000000],
        [120, 0x10000],
        [124, 0x10000],
      ])
        view.setUint32(at, v);
      box(128, 202, "mdia");
      box(136, 33, "hdlr");
      ascii("vide", 152);
      box(169, 161, "minf");
      box(177, 153, "stbl");
      box(185, 125, "stsd");
      view.setUint32(197, 1);
      box(201, 109, "avc1");
      for (const [at, v] of [
        [215, 1],
        [233, 1],
        [235, 1],
        [249, 1],
        [283, 0x18],
        [285, 0xffff],
      ])
        view.setUint16(at, v);
      view.setUint32(237, 0x480000);
      view.setUint32(241, 0x480000);
      // avcC: one 16x16 SPS (a server reads it for the size), 4-byte NAL lengths, no PPS.
      box(287, 23, "avcC");
      out.set([1, 0x42, 0xc0, 0x34, 0xff, 0xe1, 0, 6, 0x67, 0x42, 0xc0, 0x34, 0xda, 0x79, 0], 295);
      box(310, 20, "stco");
      view.setUint32(322, 1);
      view.setUint32(326, 338);
      // No samples, so zeros: a server zeroes mdat bytes no sample covers.
      box(330, size - 330, "mdat");
      break;
    }
  }
  return out;
}

/** Appends `tail` to `bytes`: a polyglot when `bytes` is a valid file. */
export function withTail(bytes, tail) {
  const out = new Uint8Array(bytes.length + tail.length);
  out.set(bytes);
  out.set(tail, bytes.length);
  return out;
}

/** A local-file header and end-of-central-directory record: enough for unzip tools to notice. */
export const ZIP_TAIL = new Uint8Array([...enc("PK\x03\x04"), ...new Array(26).fill(0), ...enc("PK\x05\x06"), ...new Array(18).fill(0)]);

/** A PNG declaring `width` x `height` pixels in its header, with no real pixels. */
export function pngDeclaring(width, height) {
  const bytes = sample("png", 64);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}
