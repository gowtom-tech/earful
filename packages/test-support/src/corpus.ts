/**
 * The crafted corpus for the structural sanitizer: every file is built here, byte by byte, so
 * nothing is downloaded and every quirk is on purpose. `contract/test/sanitize-golden.test.ts`
 * writes each case's input and expected output to contract/sanitize/cases (with
 * EARFUL_UPDATE_GOLDEN=1) and checks them; the .NET tests read the same files, so both servers are
 * held to byte-identical output.
 */
import { deflateSync } from "node:zlib";

export type Kind = "png" | "jpeg" | "gif" | "webp" | "webm" | "mp4";
export type Expect =
  | "ok"
  | "file.malformed"
  | "file.noVideo"
  | "file.metadataTrack"
  | "file.dimensionsTooLarge"
  | "file.tooManyFrames"
  | "file.animationTooLarge";

export interface CorpusCase {
  name: string;
  kind: Kind;
  expect: Expect;
  /** Run with dimension limits off (dangerouslySkipDimensionLimits). */
  skipDimensionLimits?: boolean;
  /** Run with metadata tracks allowed (dangerouslyAllowMetadataTracks). */
  allowMetadataTracks?: boolean;
  /** What the case shows. */
  note: string;
  input: Uint8Array;
}

const enc = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0xff));
const cat = (...parts: (Uint8Array | number[])[]) => {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
};
const be16 = (n: number) => [(n >>> 8) & 0xff, n & 0xff];
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const le16 = (n: number) => [n & 0xff, (n >>> 8) & 0xff];
const le24 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
const le32 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
const filler = (length: number, seed = 0) => Uint8Array.from({ length }, (_, i) => (i * 7 + seed) % 251);
/** Writes bits most significant first. */
const bitsOf = (...fields: [value: number, width: number][]) => {
  const out: number[] = [];
  let acc = 0;
  let n = 0;
  for (const [value, width] of fields) {
    for (let i = width - 1; i >= 0; i--) {
      acc = (acc << 1) | ((value >>> i) & 1);
      if (++n === 8) {
        out.push(acc);
        acc = 0;
        n = 0;
      }
    }
  }
  if (n > 0) out.push(acc << (8 - n));
  return Uint8Array.from(out);
};

/** A small but real ZIP (one stored file, "payload.txt"), the classic polyglot tail. */
export const ZIP = cat(
  enc("PK\x03\x04"),
  [20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 7, 0, 0, 0, 11, 0, 0, 0],
  enc("payload.txt"),
  enc("pwned!\n"),
  enc("PK\x01\x02"),
  [20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 7, 0, 0, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  enc("payload.txt"),
  enc("PK\x05\x06"),
  [0, 0, 0, 0, 1, 0, 1, 0, 57, 0, 0, 0, 44, 0, 0, 0, 0, 0],
);

// --- PNG -------------------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Uint8Array) => {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Uint8Array | number[] = []) => {
  const body = cat(enc(type), data);
  return cat(be32(body.length - 4), body, be32(crc32(body)));
};
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ihdr = (w: number, h: number) => chunk("IHDR", [...be32(w), ...be32(h), 8, 2, 0, 0, 0]);
/** A decodable RGB picture, w x h, in a gradient. */
const idat = (w: number, h: number) => {
  const rows: number[] = [];
  for (let y = 0; y < h; y++) {
    rows.push(0);
    for (let x = 0; x < w; x++) rows.push((x * 40) % 256, (y * 40) % 256, 128);
  }
  return chunk("IDAT", deflateSync(Uint8Array.from(rows)));
};
const png = (...chunks: Uint8Array[]) => cat(PNG_SIGNATURE, ...chunks);
const cleanPng = png(ihdr(4, 3), chunk("gAMA", be32(45455)), chunk("pHYs", [...be32(2835), ...be32(2835), 1]), idat(4, 3), chunk("IEND"));

// --- JPEG ------------------------------------------------------------------------------------

const segment = (marker: number, payload: Uint8Array | number[]) => {
  const p = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
  return cat([0xff, marker, ...be16(p.length + 2)], p);
};
const APP0 = segment(0xe0, cat(enc("JFIF\0"), [1, 1, 0, 0, 1, 0, 1, 0, 0]));
const DQT = segment(
  0xdb,
  cat(
    [0],
    filler(64, 3).map((v) => (v % 50) + 1),
  ),
);
const DHT = segment(0xc4, cat([0x00], [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
const sof = (marker: number, w: number, h: number) => segment(marker, [8, ...be16(h), ...be16(w), 3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0]);
const SOS = segment(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);
/** Entropy data with a stuffed 0xFF00 and restart markers, as real encoders write. */
const SCAN = cat(filler(40, 1), [0xff, 0x00], filler(20, 2), [0xff, 0xd0], filler(20, 3), [0xff, 0xd1], filler(10, 4));
const EOI = [0xff, 0xd9];

/** A big-endian TIFF/EXIF block: IFD0 with Make, Orientation and a GPS IFD with Dublin's position. */
function exif(orientation: number) {
  // Layout: header(8) | IFD0 at 8: count(2) + 3 entries(36) + next(4) = 42 -> 50 | "Phone\0" at 50 (6) -> 56
  // | GPS IFD at 56: count(2) + 4 entries(48) + next(4) = 54 -> 110 | lat rationals at 110 (24) | lon at 134 (24).
  const entry = (tag: number, type: number, count: number, value: number[]) => [...be16(tag), ...be16(type), ...be32(count), ...value];
  const ifd0 = [
    ...be16(3),
    ...entry(0x010f, 2, 6, be32(50)),
    ...entry(0x0112, 3, 1, [...be16(orientation), 0, 0]),
    ...entry(0x8825, 4, 1, be32(56)),
    ...be32(0),
  ];
  const gps = [
    ...be16(4),
    ...entry(0x0001, 2, 2, [0x4e, 0, 0, 0]), // "N"
    ...entry(0x0002, 5, 3, be32(110)),
    ...entry(0x0003, 2, 2, [0x57, 0, 0, 0]), // "W"
    ...entry(0x0004, 5, 3, be32(134)),
    ...be32(0),
  ];
  const rational = (n: number, d: number) => [...be32(n), ...be32(d)];
  const tiff = cat(
    enc("MM\0*"),
    be32(8),
    ifd0,
    enc("Phone\0"),
    gps,
    [...rational(53, 1), ...rational(20, 1), ...rational(5928, 100)],
    [...rational(6, 1), ...rational(15, 1), ...rational(3708, 100)],
  );
  return segment(0xe1, cat(enc("Exif\0\0"), tiff));
}
const xmpApp1 = (xml: string) => segment(0xe1, cat(enc("http://ns.adobe.com/xap/1.0/\0"), enc(xml)));
const jpegBody = (w = 16, h = 8) => cat(DQT, sof(0xc0, w, h), DHT, SOS, SCAN, EOI);

// --- GIF -------------------------------------------------------------------------------------

const gifHeader = (w: number, h: number) => cat(enc("GIF89a"), [...le16(w), ...le16(h), 0x80, 0, 0], [0, 0, 0, 255, 255, 255]);
const gifImage = (w = 2, h = 2) => cat([0x2c, 0, 0, 0, 0, ...le16(w), ...le16(h), 0], [2, 2, 0x4c, 0x01, 0]);
const GCE = [0x21, 0xf9, 4, 0x04, 10, 0, 0, 0];
const NETSCAPE = cat([0x21, 0xff, 11], enc("NETSCAPE2.0"), [3, 1, 0, 0, 0]);

// --- WebP ------------------------------------------------------------------------------------

const riffChunk = (type: string, data: Uint8Array | number[]) => {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  return cat(enc(type), le32(d.length), d, d.length % 2 ? [0] : []);
};
const riff = (...chunks: Uint8Array[]) => {
  const body = cat(enc("WEBP"), ...chunks);
  return cat(enc("RIFF"), le32(body.length), body);
};
const vp8 = (w: number, h: number, extra = 21) =>
  riffChunk("VP8 ", cat([0x50, 0x02, 0x00, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)], filler(extra, 5)));
const vp8l = (w: number, h: number) => {
  const bits = (w - 1) | ((h - 1) << 14);
  return riffChunk("VP8L", cat([0x2f, ...le32(bits >>> 0)], filler(12, 6)));
};
const vp8x = (flags: number, w: number, h: number) => riffChunk("VP8X", [flags, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]);
const anmf = (w: number, h: number) =>
  riffChunk("ANMF", cat([0, 0, 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1), 100, 0, 0, 0], vp8(w, h, 10)));

// --- MP4 -------------------------------------------------------------------------------------

const box = (type: string, ...payload: (Uint8Array | number[])[]) => {
  const p = cat(...payload);
  return cat(be32(p.length + 8), enc(type), p);
};
const fullBox = (type: string, version: number, ...payload: (Uint8Array | number[])[]) => box(type, [version, 0, 0, 0], ...payload);
const ftyp = (brand = "isom") => box("ftyp", enc(brand), be32(0x200), enc("isomiso2mp41"));
const mvhd = () => fullBox("mvhd", 0, filler(96, 9));
/** A track header; `id` sets track_ID (which fragments refer to), otherwise filler. */
const tkhd = (w: number, h: number, id?: number) =>
  fullBox(
    "tkhd",
    0,
    id === undefined ? filler(20, 1) : [0, 0, 0, 0, 0, 0, 0, 0, ...be32(id), 0, 0, 0, 0, 0, 0, 0, 0],
    filler(8, 2).fill(0),
    [0, 0, 0, 0, 0, 0, 0, 0],
    filler(36, 3),
    be32(w * 65536),
    be32(h * 65536),
  );
const hex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
// Real parameter sets, NAL header included: libx264 and libx265 (ffmpeg 7.1.1) at 64 x 48.
const H264_SPS = hex("6742c00ad9047b011000000300100000030140f1226480");
const H264_PPS = hex("68cb83cb20");
const HEVC_VPS = hex("40010c01ffff01600000030090000003000003001e959809");
const HEVC_SPS = hex("42010101600000030090000003000003001ea02083165959ae4caf0168080000030008000003005040");
const HEVC_PPS = hex("4401c173d089");
/** An unsigned exp-Golomb code (H.264 9.1) as `bitsOf` fields. */
const ue = (v: number): [number, number][] => {
  const n = Math.floor(Math.log2(v + 1));
  return [
    [0, n],
    [v + 1, n + 1],
  ];
};
/** A NAL unit from its RBSP: 00 00 0x with x <= 3 becomes 00 00 03 0x (H.264 7.4.1, H.265 7.4.2). */
const escapeRbsp = (rbsp: Uint8Array) => {
  const out: number[] = [];
  let zeros = 0;
  for (const b of rbsp) {
    if (zeros >= 2 && b <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
};
/** A baseline-profile H.264 SPS (H.264 7.3.2.1.1) declaring w x h, both multiples of 16 (no cropping). */
export const craftedH264Sps = (w: number, h: number) =>
  escapeRbsp(
    bitsOf(
      [0x67, 8], // forbidden_zero_bit, nal_ref_idc 3, nal_unit_type 7
      [66, 8], // profile_idc: baseline
      [0xc0, 8], // constraint_set0_flag, constraint_set1_flag
      [52, 8], // level_idc 5.2
      ...ue(0), // seq_parameter_set_id
      ...ue(0), // log2_max_frame_num_minus4
      ...ue(2), // pic_order_cnt_type
      ...ue(1), // max_num_ref_frames
      [0, 1], // gaps_in_frame_num_value_allowed_flag
      ...ue(w / 16 - 1), // pic_width_in_mbs_minus1
      ...ue(h / 16 - 1), // pic_height_in_map_units_minus1
      [1, 1], // frame_mbs_only_flag
      [1, 1], // direct_8x8_inference_flag
      [0, 1], // frame_cropping_flag
      [0, 1], // vui_parameters_present_flag
      [1, 1], // rbsp_stop_one_bit
    ),
  );
/** A Main-profile HEVC SPS (H.265 7.3.2.2.1) declaring w x h luma samples, multiples of 8. */
export const craftedHevcSps = (w: number, h: number) =>
  escapeRbsp(
    bitsOf(
      [0x4201, 16], // forbidden_zero_bit, nal_unit_type 33, nuh_layer_id 0, nuh_temporal_id_plus1 1
      [0, 4], // sps_video_parameter_set_id
      [0, 3], // sps_max_sub_layers_minus1
      [1, 1], // sps_temporal_id_nesting_flag
      [1, 8], // profile_tier_level: general_profile_space 0, general_tier_flag 0, general_profile_idc 1 (Main)
      [0x60000000, 32], // general_profile_compatibility_flags
      [0x9000, 16], // progressive_source_flag, frame_only_constraint_flag, then reserved bits...
      [0, 32], // ...to 48 bits
      [186, 8], // general_level_idc 6.2
      ...ue(0), // sps_seq_parameter_set_id
      ...ue(1), // chroma_format_idc: 4:2:0
      ...ue(w), // pic_width_in_luma_samples
      ...ue(h), // pic_height_in_luma_samples
      [0, 1], // conformance_window_flag
      ...ue(0), // bit_depth_luma_minus8
      ...ue(0), // bit_depth_chroma_minus8
      ...ue(4), // log2_max_pic_order_cnt_lsb_minus4
      [1, 1], // sps_sub_layer_ordering_info_present_flag
      ...ue(1), // sps_max_dec_pic_buffering_minus1
      ...ue(0), // sps_max_num_reorder_pics
      ...ue(0), // sps_max_latency_increase_plus1
      ...ue(0), // log2_min_luma_coding_block_size_minus3
      ...ue(3), // log2_diff_max_min_luma_coding_block_size
      ...ue(0), // log2_min_luma_transform_block_size_minus2
      ...ue(3), // log2_diff_max_min_luma_transform_block_size
      ...ue(0), // max_transform_hierarchy_depth_inter
      ...ue(0), // max_transform_hierarchy_depth_intra
      [0, 4], // scaling_list_enabled_flag, amp_enabled_flag, sample_adaptive_offset_enabled_flag, pcm_enabled_flag
      ...ue(0), // num_short_term_ref_pic_sets
      [0, 5], // long_term_ref_pics_present, sps_temporal_mvp_enabled, strong_intra_smoothing_enabled, vui_parameters_present, sps_extension_present
      [1, 1], // rbsp_stop_one_bit
    ),
  );
/** A NAL unit behind its big-endian length, as MP4 samples and nothing else hold them (ISO 14496-15). */
const lengthPrefixed = (unit: Uint8Array | number[], size = 4) => cat(be32(unit.length).slice(4 - size), unit);
/** A sample of `length` bytes in all: one NAL unit with the given header bytes, then filler. */
const nalSample = (length: number, header: number[], seed = 5) => lengthPrefixed(cat(header, filler(length - 4 - header.length, seed)));
const H264_IDR = [0x65];
const H264_P = [0x41];
const HEVC_IDR = [0x26, 0x01];
const HEVC_TRAIL = [0x02, 0x01];
const prefixedAll = (units: Uint8Array[]) => units.flatMap((u) => [be16(u.length), u]);
/** An AVCDecoderConfigurationRecord (ISO 14496-15 5.3.3.1): profile and level from the first SPS, NAL length size, SPS, PPS. */
const avcC = (sps: Uint8Array[] = [H264_SPS], pps: Uint8Array[] = [H264_PPS], lengthSize = 4) =>
  box(
    "avcC",
    [1, sps[0]?.[1] ?? 66, sps[0]?.[2] ?? 0xc0, sps[0]?.[3] ?? 10, 0xfc | (lengthSize - 1), 0xe0 | sps.length],
    ...prefixedAll(sps),
    [pps.length],
    ...prefixedAll(pps),
  );
/** An HEVCDecoderConfigurationRecord (ISO 14496-15 8.3.3.1), Main profile 4:2:0 8-bit, its NAL units in one array per type. */
const hvcC = (units: Uint8Array[] = [HEVC_VPS, HEVC_SPS, HEVC_PPS], lengthSize = 4) => {
  const typeOf = (u: Uint8Array) => ((u[0] as number) >> 1) & 0x3f;
  const types = [...new Set(units.map(typeOf))];
  return box(
    "hvcC",
    [1, 0x01, 0x60, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 30], // version, profile, compatibility, constraints, level
    [0xf0, 0x00, 0xfc, 0xfd, 0xf8, 0xf8, 0, 0], // min_spatial_segmentation, parallelism, chroma, bit depths, frame rate
    [0x0c | (lengthSize - 1), types.length], // byte 21: one temporal layer, nested, NAL length size; numOfArrays
    ...types.flatMap((type) => {
      const ofType = units.filter((u) => typeOf(u) === type);
      return [[0x80 | type, ...be16(ofType.length)], ...prefixedAll(ofType)];
    }),
  );
};
/** The decoder configuration a sample entry carries by default: avcC for AVC, hvcC for HEVC, else none. */
const configFor = (type: string) => (type === "avc1" || type === "avc3" ? avcC() : type === "hvc1" || type === "hev1" ? hvcC() : null);
/**
 * A VisualSampleEntry (ISO 14496-12 12.1.3): width and height at offset 24 of its payload, then its
 * decoder configuration box (null for none).
 */
const visualEntry = (type: string, w: number, h: number, config: Uint8Array | null = configFor(type)) =>
  box(
    type,
    new Uint8Array(6),
    be16(1),
    new Uint8Array(16),
    be16(w),
    be16(h),
    be32(0x480000),
    be32(0x480000),
    be32(0),
    be16(1),
    new Uint8Array(32),
    be16(0x18),
    be16(0xffff),
    config ?? [],
  );
/** A chunk offset resolved by `mp4()`: `offset` bytes into the data of the `mdat`-th mdat. */
const ref = (mdat: number, offset: number) => (0xc0de0000 | (mdat << 12) | offset) >>> 0;
const isRef = (v: number) => (v & 0xffff0000) >>> 0 === 0xc0de0000;

/** Sample tables: sizes in order, chunk offsets (`ref()` or raw), compact sizes, 64-bit offsets. */
interface Tables {
  sizes: number[];
  chunks: number[];
  perChunk?: number;
  stz2?: 4 | 8 | 16;
  co64?: boolean;
  /** Overrides stsz's sample count (to declare more samples than are listed). */
  count?: number;
  constantSize?: number;
}

const sampleTables = (t?: Tables): Uint8Array[] => {
  if (!t) return [fullBox("stco", 0, be32(1), be32(0))];
  const perChunk = t.perChunk ?? Math.ceil(t.sizes.length / t.chunks.length);
  const stsc = t.chunks.length === 0 ? fullBox("stsc", 0, be32(0)) : fullBox("stsc", 0, be32(1), be32(1), be32(perChunk), be32(1));
  let sizes: Uint8Array;
  if (t.stz2 === 16) sizes = fullBox("stz2", 0, [0, 0, 0, 16], be32(t.sizes.length), ...t.sizes.map(be16));
  else if (t.stz2 === 8) sizes = fullBox("stz2", 0, [0, 0, 0, 8], be32(t.sizes.length), t.sizes);
  else if (t.stz2 === 4) {
    const packed: number[] = [];
    for (let i = 0; i < t.sizes.length; i += 2) packed.push(((t.sizes[i] as number) << 4) | (t.sizes[i + 1] ?? 0));
    sizes = fullBox("stz2", 0, [0, 0, 0, 4], be32(t.sizes.length), packed);
  } else if (t.constantSize !== undefined) sizes = fullBox("stsz", 0, be32(t.constantSize), be32(t.count ?? t.sizes.length));
  else sizes = fullBox("stsz", 0, be32(0), be32(t.count ?? t.sizes.length), ...t.sizes.map(be32));
  const offsets = t.co64
    ? fullBox("co64", 0, be32(t.chunks.length), ...t.chunks.map((c) => [...be32(0), ...be32(c)]))
    : fullBox("stco", 0, be32(t.chunks.length), ...t.chunks.map(be32));
  return [stsc, sizes, offsets];
};

/** A track. `qt` writes QuickTime's shape: hdlr component type mhlr, and a second hdlr (dhlr alis) in minf. */
const trak = (
  w: number,
  h: number,
  handler = "vide",
  entry: Uint8Array = visualEntry("avc1", w, h),
  header = tkhd(w, h),
  tables?: Tables,
  qt = false,
) =>
  box(
    "trak",
    header,
    box(
      "mdia",
      fullBox("mdhd", 0, filler(20, 4)),
      fullBox("hdlr", 0, qt ? enc("mhlr") : be32(0), enc(handler), filler(12, 0).fill(0), enc(qt ? "\0" : "Handler\0")),
      box(
        "minf",
        ...(qt ? [fullBox("vmhd", 0, new Uint8Array(8)), fullBox("hdlr", 0, enc("dhlr"), enc("alis"), new Uint8Array(12), [0])] : []),
        box("stbl", fullBox("stsd", 0, be32(1), entry), ...sampleTables(tables)),
      ),
    ),
  );
/**
 * Concatenates an MP4 and resolves chunk offsets: `ref(i, n)` and the legacy 0 become positions in
 * the i-th mdat's data, as a muxer would have written them.
 */
const mp4 = (...parts: (Uint8Array | number[])[]) => {
  const file = cat(...parts);
  const view = new DataView(file.buffer);
  const data: number[] = [];
  for (let p = 0; p + 8 <= file.length; ) {
    const size = view.getUint32(p);
    const type = String.fromCharCode(...file.subarray(p + 4, p + 8));
    if (type === "mdat") data.push(p + (size === 1 ? 16 : 8));
    if (size < 8) break;
    p += size === 1 ? Number(view.getBigUint64(p + 8)) : size;
  }
  const resolve = (v: number) => (isRef(v) ? (data[(v >>> 12) & 0xf] ?? 0) + (v & 0xfff) : v === 0 ? (data[0] ?? 0) : v);
  for (let i = 0; i + 16 <= file.length; i++) {
    const type = String.fromCharCode(...file.subarray(i, i + 4));
    if (type !== "stco" && type !== "co64") continue;
    const count = view.getUint32(i + 8);
    for (let k = 0; k < count; k++) {
      const at = type === "stco" ? i + 12 + k * 4 : i + 16 + k * 8;
      if (at + 4 > file.length) break;
      view.setUint32(at, resolve(view.getUint32(at)));
    }
  }
  return file;
};
const XYZ = box("©xyz", be16(18), be16(0x15c7), enc("+53.3498-006.2603/"));
const appleMeta = fullBox(
  "meta",
  0,
  fullBox("hdlr", 0, be32(0), enc("mdta"), filler(12, 0).fill(0), [0]),
  box("keys", enc("com.apple.quicktime.location.ISO6709")),
  box("ilst", enc("+53.3498-006.2603+010.000/")),
);
const mdat = (length: number) => box("mdat", filler(length, 8));
/** Two H.264 samples, 20 and 12 bytes, each one length-prefixed NAL unit. */
const AVC_SAMPLES = cat(nalSample(20, H264_IDR), nalSample(12, H264_P));
/** A full box with flags (ISO 14496-12 4.2). */
const flaggedBox = (type: string, flags: number, ...payload: (Uint8Array | number[])[]) =>
  box(type, [0, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff], ...payload);
/** Track 1's defaults for fragments: sample description 1, nothing else. */
const MVEX = box("mvex", fullBox("trex", 0, be32(1), be32(1), be32(0), be32(0), be32(0)));
/** A moov for a fragmented file: one video track (track_ID 1) with empty sample tables, and mvex. */
const fragmentedMoov = (entry = visualEntry("avc1", 64, 48)) =>
  box("moov", mvhd(), trak(64, 48, "vide", entry, tkhd(64, 48, 1), { sizes: [], chunks: [] }), MVEX);
/**
 * A fragment of track 1 as ffmpeg writes it: moof (mfhd; traf with tfhd default-base-is-moof,
 * default duration and flags; tfdt; one trun with data_offset, first_sample_flags and each sample's
 * duration and size), then an mdat holding exactly the samples.
 */
const fragment = (sequence: number, samples: Uint8Array[]) => {
  const moof = (dataOffset: number) =>
    box(
      "moof",
      fullBox("mfhd", 0, be32(sequence)),
      box(
        "traf",
        flaggedBox("tfhd", 0x020028, be32(1), be32(512), be32(0x01010000)),
        fullBox("tfdt", 1, be32(0), be32(sequence * 1024)),
        flaggedBox(
          "trun",
          0x000305,
          be32(samples.length),
          be32(dataOffset),
          be32(0x02000000),
          ...samples.flatMap((x) => [be32(512), be32(x.length)]),
        ),
      ),
    );
  const length = moof(0).length;
  return cat(moof(length + 8), box("mdat", ...samples));
};

// --- WebM ------------------------------------------------------------------------------------

const vint = (n: number, width?: number) => {
  let w = width ?? 1;
  if (width === undefined) while (n >= 2 ** (7 * w) - 1) w++;
  const out: number[] = [];
  let v = n;
  for (let i = 0; i < w; i++) {
    out.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  out[0] = (out[0] as number) | (0x80 >> (w - 1));
  return out;
};
const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const el = (id: number[], ...payload: (Uint8Array | number[])[]) => {
  const p = cat(...payload);
  return cat(id, vint(p.length), p);
};
const elUnknown = (id: number[], ...payload: (Uint8Array | number[])[]) => cat(id, UNKNOWN, ...payload);
const EBML = el(
  [0x1a, 0x45, 0xdf, 0xa3],
  el([0x42, 0x86], [1]),
  el([0x42, 0xf7], [1]),
  el([0x42, 0x82], enc("webm")),
  el([0x42, 0x87], [4]),
  el([0x42, 0x85], [2]),
);
const INFO = el(
  [0x15, 0x49, 0xa9, 0x66],
  el([0x2a, 0xd7, 0xb1], be32(1000000).slice(1)),
  el([0x4d, 0x80], enc("Chrome")),
  el([0x57, 0x41], enc("Chrome")),
);
const tracks = (w: number, h: number) =>
  el(
    [0x16, 0x54, 0xae, 0x6b],
    el(
      [0xae],
      el([0xd7], [1]),
      el([0x73, 0xc5], [1]),
      el([0x83], [1]),
      el([0x86], enc("V_VP8")),
      el([0xe0], el([0xb0], be16(w)), el([0xba], be16(h))),
    ),
  );
/** Tracks holding one video track with the given Video element children. */
const tracksWith = (...video: Uint8Array[]) =>
  el([0x16, 0x54, 0xae, 0x6b], el([0xae], el([0xd7], [1]), el([0x83], [1]), el([0x86], enc("V_VP8")), el([0xe0], ...video)));
const SEGMENT_ID = [0x18, 0x53, 0x80, 0x67];
const CLUSTER_ID = [0x1f, 0x43, 0xb6, 0x75];
/** A SimpleBlock on track 1 holding a VP8 inter frame (frame tag bit 0 set), which declares no size. */
const simpleBlock = (n: number) => el([0xa3], [0x81, 0, n, 0x80], [0x01], filler(29, n));
/** A VP8 keyframe header declaring w x h (RFC 6386 9.1), then filler. */
const vp8Keyframe = (w: number, h: number) => cat([0x50, 0x02, 0x00, 0x9d, 0x01, 0x2a], le16(w), le16(h), filler(20, 3));
/** A VP9 profile 0 keyframe header declaring w x h (VP9 bitstream 6.2), then filler. */
const vp9Keyframe = (w: number, h: number) =>
  cat(
    bitsOf([2, 2], [0, 1], [0, 1], [0, 1], [0, 1], [1, 1], [0, 1], [0x498342, 24], [0, 3], [0, 1], [w - 1, 16], [h - 1, 16]),
    filler(20, 4),
  );
/** Tracks holding one video track: codec, size, and any more TrackEntry children. */
const videoTracks = (codec: string, w: number, h: number, ...more: Uint8Array[]) =>
  el(
    [0x16, 0x54, 0xae, 0x6b],
    el([0xae], el([0xd7], [1]), el([0x83], [1]), el([0x86], enc(codec)), el([0xe0], el([0xb0], be16(w)), el([0xba], be16(h))), ...more),
  );
const block = (frame: Uint8Array, track = 1, flags = 0x80) => el([0xa3], [0x80 | track, 0, 0, flags], frame);
const webmWith = (header: Uint8Array, ...segment: Uint8Array[]) => cat(header, elUnknown(SEGMENT_ID, INFO, ...segment));
const clusterChildren = (t: number) => cat(el([0xe7], [t]), simpleBlock(1), simpleBlock(2));
const TAGS = el(
  [0x12, 0x54, 0xc3, 0x67],
  el([0x73, 0x73], el([0x67, 0xc8], el([0x45, 0xa3], enc("LOCATION")), el([0x44, 0x87], enc("+53.3498-006.2603/")))),
);
const ATTACHMENTS = el(
  [0x19, 0x41, 0xa4, 0x69],
  el([0x61, 0xa7], el([0x46, 0x6e], enc("x.exe")), el([0x46, 0x60], enc("application/x-msdownload")), el([0x46, 0x5c], enc("MZ\x90\0"))),
);

// --- The cases -------------------------------------------------------------------------------

export function corpus(): CorpusCase[] {
  const cases: CorpusCase[] = [];
  const add = (c: CorpusCase) => cases.push(c);

  // PNG
  add({ name: "png-clean", kind: "png", expect: "ok", note: "A clean picture comes out byte for byte.", input: cleanPng });
  add({ name: "png-appended-zip", kind: "png", expect: "ok", note: "A ZIP after IEND (polyglot) is cut off.", input: cat(cleanPng, ZIP) });
  add({
    name: "png-metadata",
    kind: "png",
    expect: "ok",
    note: "tEXt, zTXt, iTXt (XMP), eXIf (GPS), tIME and a private chunk are dropped; sRGB, gAMA and pHYs stay.",
    input: png(
      ihdr(4, 3),
      chunk("sRGB", [0]),
      chunk("tEXt", enc("Comment\0shot on my phone at home")),
      chunk("zTXt", cat(enc("Author\0\0"), deflateSync(enc("Jane Visitor")))),
      chunk("iTXt", enc("XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta><exif:GPSLatitude>53,20.98N</exif:GPSLatitude></x:xmpmeta>")),
      chunk("eXIf", exif(1).subarray(10)),
      chunk("tIME", [0x07, 0xea, 11, 8, 12, 0, 0]),
      chunk("gAMA", be32(45455)),
      chunk("prVt", enc("hidden payload")),
      idat(4, 3),
      chunk("tEXt", enc("Comment\0after the pixels")),
      chunk("IEND"),
    ),
  });
  add({
    name: "png-truncated",
    kind: "png",
    expect: "file.malformed",
    note: "No IEND: an incomplete file is refused.",
    input: cleanPng.subarray(0, cleanPng.length - 6),
  });
  add({
    name: "png-bad-length",
    kind: "png",
    expect: "file.malformed",
    note: "A chunk claiming more bytes than the file has.",
    input: png(ihdr(4, 3), cat(be32(100000), enc("IDAT"), filler(20)), chunk("IEND")),
  });
  add({
    name: "png-unknown-critical",
    kind: "png",
    expect: "file.malformed",
    note: "An unknown critical chunk (upper-case first letter).",
    input: png(ihdr(4, 3), idat(4, 3), chunk("ZZZZ", [1, 2]), chunk("IEND")),
  });
  add({
    name: "png-header-bomb",
    kind: "png",
    expect: "file.dimensionsTooLarge",
    note: "100000 x 100000 declared in 60 bytes.",
    input: png(ihdr(100000, 100000), idat(4, 3), chunk("IEND")),
  });
  add({
    name: "png-header-bomb-allowed",
    kind: "png",
    expect: "ok",
    skipDimensionLimits: true,
    note: "The same file with dangerouslySkipDimensionLimits.",
    input: png(ihdr(100000, 100000), idat(4, 3), chunk("IEND")),
  });
  add({
    name: "png-pixel-bomb",
    kind: "png",
    expect: "file.dimensionsTooLarge",
    note: "9000 x 9000 fits each side but is 81 MP.",
    input: png(ihdr(9000, 9000), idat(4, 3), chunk("IEND")),
  });
  {
    const frames: Uint8Array[] = [];
    for (let i = 0; i < 1001; i++)
      frames.push(chunk("fcTL", [...be32(i), ...be32(4), ...be32(3), ...be32(0), ...be32(0), 0, 1, 0, 10, 0, 0]));
    add({
      name: "png-apng-too-many-frames",
      kind: "png",
      expect: "file.tooManyFrames",
      note: "An animated PNG with 1001 frames.",
      input: png(
        ihdr(4, 3),
        chunk("acTL", [...be32(1001), ...be32(0)]),
        ...frames.slice(0, 1),
        idat(4, 3),
        ...frames.slice(1),
        chunk("IEND"),
      ),
    });
  }

  // JPEG
  add({
    name: "jpeg-clean",
    kind: "jpeg",
    expect: "ok",
    note: "JFIF, tables, frame, scan with restarts and stuffing: unchanged.",
    input: cat([0xff, 0xd8], APP0, jpegBody()),
  });
  add({
    name: "jpeg-exif-gps",
    kind: "jpeg",
    expect: "ok",
    note: "A phone photo: the EXIF with GPS goes; only the orientation (6) is written back.",
    input: cat([0xff, 0xd8], exif(6), jpegBody()),
  });
  add({
    name: "jpeg-exif-upright",
    kind: "jpeg",
    expect: "ok",
    note: "Orientation 1 needs no EXIF at all.",
    input: cat([0xff, 0xd8], APP0, exif(1), jpegBody()),
  });
  add({
    name: "jpeg-motion-photo",
    kind: "jpeg",
    expect: "ok",
    note: "A motion photo: the XMP and the MP4 after EOI are cut, the picture stays; orientation after APP0.",
    input: cat(
      [0xff, 0xd8],
      APP0,
      exif(8),
      xmpApp1('<x:xmpmeta><rdf:Description GCamera:MotionPhoto="1" Container:Length="120"/></x:xmpmeta>'),
      jpegBody(),
      ftyp("mp42"),
      box("moov", mvhd()),
      mdat(40),
    ),
  });
  add({
    name: "jpeg-app-segments",
    kind: "jpeg",
    expect: "ok",
    note: "ICC (APP2) and Adobe (APP14) stay; MPF (APP2), Photoshop (APP13), APP15 and COM go; fill bytes before EOI go.",
    input: cat(
      [0xff, 0xd8],
      APP0,
      segment(0xe2, cat(enc("ICC_PROFILE\0"), [1, 1], filler(40, 7))),
      segment(0xe2, cat(enc("MPF\0"), filler(30, 8))),
      segment(0xed, cat(enc("Photoshop 3.0\0"), filler(30, 9))),
      segment(0xee, cat(enc("Adobe"), [0, 100, 0, 0, 0, 0, 1])),
      segment(0xef, enc("vendor secrets")),
      segment(0xfe, enc("comment: taken at 1 Main St")),
      DQT,
      sof(0xc0, 16, 8),
      DHT,
      SOS,
      SCAN,
      [0xff, 0xff, 0xff],
      EOI,
    ),
  });
  add({
    name: "jpeg-progressive",
    kind: "jpeg",
    expect: "ok",
    note: "Progressive: several scans with tables between them.",
    input: cat(
      [0xff, 0xd8],
      APP0,
      DQT,
      sof(0xc2, 16, 8),
      DHT,
      SOS,
      SCAN,
      DHT,
      segment(0xda, [1, 1, 0x00, 1, 5, 0]),
      filler(30, 2),
      segment(0xdd, [0, 4]),
      SOS,
      SCAN,
      EOI,
    ),
  });
  add({
    name: "jpeg-truncated",
    kind: "jpeg",
    expect: "file.malformed",
    note: "No EOI.",
    input: cat([0xff, 0xd8], APP0, DQT, sof(0xc0, 16, 8), DHT, SOS, SCAN),
  });
  add({
    name: "jpeg-scan-before-frame",
    kind: "jpeg",
    expect: "file.malformed",
    note: "A scan before any frame header.",
    input: cat([0xff, 0xd8], APP0, DQT, DHT, SOS, SCAN, EOI),
  });
  add({
    name: "jpeg-bad-length",
    kind: "jpeg",
    expect: "file.malformed",
    note: "A segment longer than the file.",
    input: cat([0xff, 0xd8], [0xff, 0xe1, 0xff, 0xf0], filler(30)),
  });
  add({
    name: "jpeg-header-bomb",
    kind: "jpeg",
    expect: "file.dimensionsTooLarge",
    note: "65000 x 65000 in the frame header.",
    input: cat([0xff, 0xd8], APP0, jpegBody(65000, 65000)),
  });

  // GIF
  add({
    name: "gif-comments",
    kind: "gif",
    expect: "ok",
    note: "Comment, plain-text and XMP extensions go; looping, graphic control and both frames stay; data after the trailer goes.",
    input: cat(
      gifHeader(2, 2),
      NETSCAPE,
      [0x21, 0xfe, 18],
      enc("made at 1 Main St."),
      [0],
      GCE,
      gifImage(),
      [0x21, 0x01, 12, 0, 0, 0, 0, 2, 0, 2, 0, 8, 8, 0, 1, 5],
      enc("hello"),
      [0],
      cat([0x21, 0xff, 11], enc("XMP DataXMP"), [20], enc("<x:xmpmeta>GPS</x:xm"), [0]),
      GCE,
      gifImage(),
      [0x3b],
      ZIP,
    ),
  });
  add({ name: "gif-truncated", kind: "gif", expect: "file.malformed", note: "No trailer.", input: cat(gifHeader(2, 2), GCE, gifImage()) });
  add({
    name: "gif-bad-block",
    kind: "gif",
    expect: "file.malformed",
    note: "A block that is neither image, extension nor trailer.",
    input: cat(gifHeader(2, 2), gifImage(), [0x99, 0, 0x3b]),
  });
  add({
    name: "gif-header-bomb",
    kind: "gif",
    expect: "file.dimensionsTooLarge",
    note: "A 65535 x 65535 canvas.",
    input: cat(gifHeader(65535, 65535), gifImage(), [0x3b]),
  });
  {
    const frames: Uint8Array[] = [];
    for (let i = 0; i < 1001; i++) frames.push(cat(GCE, gifImage()));
    add({
      name: "gif-too-many-frames",
      kind: "gif",
      expect: "file.tooManyFrames",
      note: "1001 frames.",
      input: cat(gifHeader(2, 2), NETSCAPE, ...frames, [0x3b]),
    });
  }

  // WebP
  add({ name: "webp-clean", kind: "webp", expect: "ok", note: "A simple lossy WebP: unchanged.", input: riff(vp8(16, 8)) });
  add({ name: "webp-lossless", kind: "webp", expect: "ok", note: "A simple lossless WebP: unchanged.", input: riff(vp8l(16, 8)) });
  add({
    name: "webp-exif",
    kind: "webp",
    expect: "ok",
    note: "EXIF, XMP and an unknown chunk go; the VP8X flags and the RIFF size are fixed; ICC stays.",
    input: riff(
      vp8x(0x2c, 16, 8),
      riffChunk("ICCP", filler(31, 4)),
      vp8(16, 8),
      riffChunk("EXIF", exif(6).subarray(10)),
      riffChunk("XMP ", enc("<x:xmpmeta>GPS</x:xmpmeta>")),
      riffChunk("ABCD", [1, 2, 3]),
    ),
  });
  add({
    name: "webp-animated",
    kind: "webp",
    expect: "ok",
    note: "An animation keeps ANIM and its frames, loses its EXIF.",
    input: riff(vp8x(0x0a, 16, 8), riffChunk("ANIM", [0, 0, 0, 0, 0, 0]), anmf(16, 8), anmf(8, 8), riffChunk("EXIF", exif(1).subarray(10))),
  });
  add({
    name: "webp-animated-many-frames",
    kind: "webp",
    expect: "ok",
    note: "An animation of 20 frames keeps them all.",
    input: riff(vp8x(0x0a, 16, 8), riffChunk("ANIM", [0, 0, 0, 0, 0, 0]), ...Array.from({ length: 20 }, () => anmf(16, 8))),
  });
  add({ name: "webp-appended", kind: "webp", expect: "ok", note: "Bytes after the RIFF size are cut.", input: cat(riff(vp8(16, 8)), ZIP) });
  {
    const whole = riff(vp8(16, 8));
    add({
      name: "webp-truncated",
      kind: "webp",
      expect: "file.malformed",
      note: "A RIFF size beyond the end of the file.",
      input: whole.subarray(0, whole.length - 10),
    });
  }
  add({
    name: "webp-no-image",
    kind: "webp",
    expect: "file.malformed",
    note: "VP8X with no picture data.",
    input: riff(vp8x(0x08, 16, 8), riffChunk("EXIF", [1, 2])),
  });
  add({
    name: "webp-header-bomb",
    kind: "webp",
    expect: "file.dimensionsTooLarge",
    note: "A 16384 x 16384 canvas over a tiny picture.",
    input: riff(vp8x(0, 16384, 16384), vp8(16, 8)),
  });

  // MP4
  const movie = (w = 1920, h = 1080) =>
    box("moov", mvhd(), trak(w, h), box("udta", XYZ, box("XMP_", enc("<x:xmpmeta>GPS</x:xmpmeta>"))), appleMeta);
  add({
    name: "mp4-clean",
    kind: "mp4",
    expect: "ok",
    note: "ftyp, moov, mdat with no metadata: unchanged.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(640, 360)), mdat(64)),
  });
  add({
    name: "mp4-quicktime",
    kind: "mp4",
    expect: "ok",
    note: "An iPhone-style QuickTime brand; the empty wide box becomes free.",
    input: mp4(ftyp("qt  "), box("moov", mvhd(), trak(640, 360)), box("wide"), mdat(64)),
  });
  add({
    name: "mp4-location",
    kind: "mp4",
    expect: "ok",
    note: "udta (©xyz, XMP_) and Apple's meta location become zeroed free boxes of the same size; free box content is zeroed; the ZIP after the last box goes.",
    input: mp4(ftyp(), movie(), box("free", enc("leftover encoder notes")), mdat(64), ZIP),
  });
  add({
    name: "mp4-uuid-xmp",
    kind: "mp4",
    expect: "ok",
    note: "A top-level XMP uuid box and a top-level udta are neutralised.",
    input: cat(
      ftyp(),
      box("uuid", [0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac], enc("<x:xmpmeta/>")),
      box("moov", mvhd(), trak(640, 360)),
      mdat(32),
      box("udta", XYZ),
    ),
  });
  add({
    name: "mp4-largesize",
    kind: "mp4",
    expect: "ok",
    note: "An mdat with a 64-bit size.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(640, 360)), [0, 0, 0, 1], enc("mdat"), [0, 0, 0, 0, 0, 0, 0, 16 + 40], filler(40, 3)),
  });
  {
    const whole = mp4(ftyp(), box("moov", mvhd(), trak(640, 360)), mdat(200));
    add({
      name: "mp4-truncated",
      kind: "mp4",
      expect: "file.malformed",
      note: "The mdat runs past the end of the file.",
      input: whole.subarray(0, whole.length - 50),
    });
  }
  add({ name: "mp4-no-moov", kind: "mp4", expect: "file.malformed", note: "No movie header at all.", input: mp4(ftyp(), mdat(64)) });
  add({
    name: "mp4-bad-child",
    kind: "mp4",
    expect: "file.malformed",
    note: "A box inside moov that runs past moov.",
    input: mp4(ftyp(), box("moov", mvhd(), cat(be32(5000), enc("trak"), filler(10))), mdat(16)),
  });
  add({
    name: "mp4-header-bomb",
    kind: "mp4",
    expect: "file.dimensionsTooLarge",
    note: "A 30000 x 30000 track.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(30000, 30000)), mdat(64)),
  });

  // WebM
  add({
    name: "webm-clean",
    kind: "webm",
    expect: "ok",
    note: "A known-size Segment with Info, Tracks and a Cluster: unchanged.",
    input: cat(EBML, el([0x18, 0x53, 0x80, 0x67], INFO, tracks(640, 480), el([0x1f, 0x43, 0xb6, 0x75], clusterChildren(0)))),
  });
  add({
    name: "webm-tags",
    kind: "webm",
    expect: "ok",
    note: "Tags (location) become a Void of the same length; bytes after the Segment go.",
    input: cat(EBML, el([0x18, 0x53, 0x80, 0x67], INFO, tracks(640, 480), el([0x1f, 0x43, 0xb6, 0x75], clusterChildren(0)), TAGS), ZIP),
  });
  add({
    name: "webm-attachments",
    kind: "webm",
    expect: "ok",
    note: "Attachments (files inside the video) become a Void.",
    input: cat(EBML, el([0x18, 0x53, 0x80, 0x67], INFO, tracks(640, 480), ATTACHMENTS, el([0x1f, 0x43, 0xb6, 0x75], clusterChildren(0)))),
  });
  add({
    name: "webm-recorder",
    kind: "webm",
    expect: "ok",
    note: "What browsers record: unknown-size Segment and Clusters; the ZIP after the last cluster goes.",
    input: cat(
      EBML,
      elUnknown(
        [0x18, 0x53, 0x80, 0x67],
        INFO,
        tracks(1280, 720),
        elUnknown([0x1f, 0x43, 0xb6, 0x75], clusterChildren(0)),
        elUnknown([0x1f, 0x43, 0xb6, 0x75], clusterChildren(5)),
      ),
      ZIP,
    ),
  });
  {
    const whole = cat(EBML, el([0x18, 0x53, 0x80, 0x67], INFO, tracks(640, 480), el([0x1f, 0x43, 0xb6, 0x75], clusterChildren(0))));
    add({
      name: "webm-truncated",
      kind: "webm",
      expect: "file.malformed",
      note: "A Segment size beyond the end of the file.",
      input: whole.subarray(0, whole.length - 20),
    });
  }
  add({
    name: "webm-bad-block",
    kind: "webm",
    expect: "file.malformed",
    note: "A SimpleBlock in an unknown-size Cluster that runs past the end.",
    input: cat(
      EBML,
      elUnknown([0x18, 0x53, 0x80, 0x67], INFO, elUnknown([0x1f, 0x43, 0xb6, 0x75], el([0xe7], [0]), [0xa3, 0x40, 0x80], filler(10))),
    ),
  });
  add({
    name: "webm-header-bomb",
    kind: "webm",
    expect: "file.dimensionsTooLarge",
    note: "A 20000 x 20000 video track.",
    input: cat(EBML, el([0x18, 0x53, 0x80, 0x67], INFO, tracks(20000, 20000))),
  });

  // Found by review: payloads hidden in kept structures, metadata tracks, nesting, missing sizes.
  {
    // A ZIP whose comment covers the 12-byte IEND, stored in a pHYs chunk before it: unzip still
    // finds it, so pHYs (and every fixed-size chunk) must have its exact length to be kept.
    const zip = Uint8Array.from(ZIP);
    new DataView(zip.buffer).setUint16(zip.length - 2, 12, true);
    add({
      name: "png-zip-in-phys",
      kind: "png",
      expect: "ok",
      note: "A pHYs chunk of the wrong length (it holds a ZIP) is dropped.",
      input: png(ihdr(4, 3), idat(4, 3), chunk("pHYs", zip), chunk("IEND")),
    });
  }
  add({
    name: "png-chunk-lengths",
    kind: "png",
    expect: "ok",
    note: "Kept chunks need their exact length for the colour type: gAMA 5, sRGB 2, tRNS 7 (RGB) go; cHRM 32, bKGD 6 stay.",
    input: png(
      ihdr(4, 3),
      chunk("cHRM", filler(32, 1)),
      chunk("gAMA", filler(5, 2)),
      chunk("sRGB", [0, 0]),
      chunk("tRNS", filler(7, 3)),
      chunk("bKGD", filler(6, 4)),
      idat(4, 3),
      chunk("IEND"),
    ),
  });
  add({
    name: "png-iend-data",
    kind: "png",
    expect: "ok",
    note: "Data inside IEND is dropped: IEND is always written empty.",
    input: png(ihdr(4, 3), idat(4, 3), chunk("IEND", enc("<html>payload</html>"))),
  });
  add({
    name: "png-fctl-outside",
    kind: "png",
    expect: "file.malformed",
    note: "An APNG frame that does not fit the canvas.",
    input: png(
      ihdr(4, 3),
      chunk("acTL", [...be32(1), ...be32(0)]),
      chunk("fcTL", [...be32(0), ...be32(4), ...be32(3), ...be32(1), ...be32(0), 0, 1, 0, 10, 0, 0]),
      idat(4, 3),
      chunk("IEND"),
    ),
  });
  add({
    name: "jpeg-jfif-thumbnail",
    kind: "jpeg",
    expect: "ok",
    note: "A JFIF thumbnail (an uncropped copy of the picture) is dropped; APP0 is rewritten without it.",
    input: cat([0xff, 0xd8], segment(0xe0, cat(enc("JFIF\0"), [1, 2, 1, 0, 72, 0, 72, 2, 1], filler(6, 9))), jpegBody()),
  });
  add({
    name: "jpeg-jfxx",
    kind: "jpeg",
    expect: "ok",
    note: "A JFXX extension (another thumbnail) and a non-JFIF APP0 are dropped.",
    input: cat(
      [0xff, 0xd8],
      APP0,
      segment(0xe0, cat(enc("JFXX\0"), [0x10], filler(40, 2))),
      segment(0xe0, enc("AVI1 payload")),
      jpegBody(),
    ),
  });
  add({
    name: "jpeg-adobe-length",
    kind: "jpeg",
    expect: "ok",
    note: "An Adobe APP14 that is not exactly 12 bytes long is dropped.",
    input: cat([0xff, 0xd8], APP0, segment(0xee, cat(enc("Adobe"), [0, 100, 0, 0, 0, 0, 1], enc("PK hidden"))), jpegBody()),
  });
  {
    const scans = (n: number) => {
      const parts: Uint8Array[] = [];
      for (let i = 0; i < n; i++) parts.push(SOS, filler(8, i));
      return cat(...parts);
    };
    add({
      name: "jpeg-100-scans",
      kind: "jpeg",
      expect: "ok",
      note: "100 scans is the most accepted.",
      input: cat([0xff, 0xd8], APP0, DQT, sof(0xc2, 16, 8), DHT, scans(100), EOI),
    });
    add({
      name: "jpeg-101-scans",
      kind: "jpeg",
      expect: "file.malformed",
      note: "101 scans: refused (progressive scans cost decoders CPU each).",
      input: cat([0xff, 0xd8], APP0, DQT, sof(0xc2, 16, 8), DHT, scans(101), EOI),
    });
  }
  add({
    name: "gif-frame-outside",
    kind: "gif",
    expect: "file.malformed",
    note: "A frame at (1, 0) that is as wide as the canvas: it does not fit.",
    input: cat(gifHeader(2, 2), [0x2c, 1, 0, 0, 0, ...le16(2), ...le16(2), 0], [2, 2, 0x4c, 0x01, 0], [0x3b]),
  });
  add({
    name: "webp-anmf-outside",
    kind: "webp",
    expect: "file.malformed",
    note: "An animation frame placed past the canvas edge.",
    input: riff(
      vp8x(0x02, 16, 8),
      riffChunk("ANIM", [0, 0, 0, 0, 0, 0]),
      riffChunk("ANMF", cat([4, 0, 0, 0, 0, 0, ...le24(15), ...le24(7), 100, 0, 0, 0], vp8(16, 8, 10))),
    ),
  });
  {
    const payload = enc("<html><script>alert(1)</script>PAYLOAD</html>");
    add({
      name: "webm-void-payload",
      kind: "webm",
      expect: "ok",
      note: "Void elements keep their length but lose their content, in the Segment and in Clusters.",
      input: cat(
        EBML,
        elUnknown(
          SEGMENT_ID,
          tracks(640, 480),
          el([0xec], payload),
          elUnknown(CLUSTER_ID, el([0xe7], [0]), el([0xec], payload), simpleBlock(1)),
        ),
      ),
    });
  }
  add({
    name: "webm-info-title-date",
    kind: "webm",
    expect: "ok",
    note: "Info Title and DateUTC are zeroed (length kept); the muxer names stay.",
    input: cat(
      EBML,
      el(
        SEGMENT_ID,
        el(
          [0x15, 0x49, 0xa9, 0x66],
          el([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]),
          el([0x7b, 0xa9], enc("Holiday at 1 Main St")),
          el([0x44, 0x61], filler(8, 1)),
          el([0x4d, 0x80], enc("Chrome")),
        ),
        tracks(640, 480),
      ),
    ),
  });
  add({
    name: "webm-pixelwidth-8-bytes",
    kind: "webm",
    expect: "file.dimensionsTooLarge",
    note: "An 8-byte PixelWidth of all ones is a huge width, never a negative one.",
    input: cat(EBML, elUnknown(SEGMENT_ID, tracksWith(el([0xb0], new Uint8Array(8).fill(0xff)), el([0xba], [16])))),
  });
  add({
    name: "webm-pixelwidth-9-bytes",
    kind: "webm",
    expect: "file.malformed",
    note: "An unsigned integer longer than 8 bytes.",
    input: cat(EBML, elUnknown(SEGMENT_ID, tracksWith(el([0xb0], new Uint8Array(9).fill(0x01)), el([0xba], [16])))),
  });
  add({
    name: "webm-no-pixelwidth",
    kind: "webm",
    expect: "file.malformed",
    note: "A video track without a width.",
    input: cat(EBML, elUnknown(SEGMENT_ID, tracksWith(el([0xba], [16])))),
  });
  add({
    name: "webm-zero-size",
    kind: "webm",
    expect: "file.malformed",
    note: "A video track of 0 x 16.",
    input: cat(EBML, elUnknown(SEGMENT_ID, tracksWith(el([0xb0], [0]), el([0xba], [16])))),
  });
  add({
    name: "webm-audio-only",
    kind: "webm",
    expect: "file.noVideo",
    note: "No video track at all.",
    input: cat(
      EBML,
      elUnknown(
        SEGMENT_ID,
        el(
          [0x16, 0x54, 0xae, 0x6b],
          el([0xae], el([0xd7], [1]), el([0x83], [2]), el([0x86], enc("A_OPUS")), el([0xe1], el([0xb5], be32(0x473b8000)))),
        ),
      ),
    ),
  });
  // MP4 timed metadata: GPS and sensor data live in mdat samples. Their bytes are zeroed in place,
  // located through the sample tables, as long as that is provably safe; otherwise refused.
  /** 32 bytes of video samples, then two 16-byte GPS samples. */
  const gpsMdat = () => box("mdat", AVC_SAMPLES, enc("+53.3498-006.2603/GPS-SAMPLE-01+"));
  const gpsTrack = (handler: string, entry: string, tables: Tables = { sizes: [16, 16], chunks: [ref(0, 32)] }) =>
    trak(0, 0, handler, box(entry, new Uint8Array(6), be16(1)), tkhd(0, 0), tables);
  const videoWithSamples = trak(640, 360, "vide", visualEntry("avc1", 640, 360), tkhd(640, 360), { sizes: [20, 12], chunks: [ref(0, 0)] });
  const withGps = (track: Uint8Array, brand = "isom", ...extra: Uint8Array[]) =>
    mp4(ftyp(brand), box("moov", mvhd(), videoWithSamples, track), gpsMdat(), ...extra);
  add({
    name: "mp4-gpmd",
    kind: "mp4",
    expect: "ok",
    note: "A GoPro GPMF (gpmd) track: its samples are zeroed, the video kept.",
    input: withGps(gpsTrack("meta", "gpmd")),
  });
  {
    // A GoPro writes one GPMF chunk per second: every one is zeroed, however many there are.
    const chunks = 10;
    const mdat = box(
      "mdat",
      AVC_SAMPLES,
      ...Array.from({ length: chunks }, (_, i) => enc(`+53.349-6.26/G${String(i).padStart(2, "0")}`) /* 16 bytes, one sample */),
    );
    const track = gpsTrack("meta", "gpmd", {
      sizes: Array(chunks).fill(16),
      chunks: Array.from({ length: chunks }, (_, i) => ref(0, 32 + 16 * i)),
      perChunk: 1,
    });
    add({
      name: "mp4-gpmd-many-chunks",
      kind: "mp4",
      expect: "ok",
      note: "A GPMF track in 10 chunks, one a second as a GoPro writes it: every chunk is zeroed.",
      input: mp4(ftyp("isom"), box("moov", mvhd(), videoWithSamples, track), mdat),
    });
  }
  add({
    name: "mp4-gpmd-allowed",
    kind: "mp4",
    expect: "ok",
    allowMetadataTracks: true,
    note: "The same file with dangerouslyAllowMetadataTracks: kept intact.",
    input: withGps(gpsTrack("meta", "gpmd")),
  });
  add({
    name: "mp4-camm",
    kind: "mp4",
    expect: "ok",
    note: "An Android camera-motion (camm) track, zeroed.",
    input: withGps(gpsTrack("camm", "camm")),
  });
  add({
    name: "mp4-mebx",
    kind: "mp4",
    expect: "ok",
    note: "A QuickTime metadata (mebx) sample entry, zeroed.",
    input: withGps(gpsTrack("mdta", "mebx"), "qt  "),
  });
  add({
    name: "mp4-meta-handler",
    kind: "mp4",
    expect: "ok",
    note: "Any track whose handler is meta, zeroed.",
    input: withGps(gpsTrack("meta", "mett")),
  });
  add({
    name: "mp4-meta-stz2",
    kind: "mp4",
    expect: "ok",
    note: "Compact sample sizes (stz2, 4-bit fields) and 64-bit chunk offsets.",
    input: withGps(gpsTrack("meta", "gpmd", { sizes: [8, 8, 8, 8], chunks: [ref(0, 32)], stz2: 4, co64: true })),
  });
  add({
    name: "mp4-meta-stz2-16",
    kind: "mp4",
    expect: "ok",
    note: "Compact sample sizes with 16-bit fields, two chunks.",
    input: withGps(gpsTrack("meta", "gpmd", { sizes: [16, 16], chunks: [ref(0, 32), ref(0, 48)], perChunk: 1, stz2: 16 })),
  });
  add({
    name: "mp4-meta-overlap",
    kind: "mp4",
    expect: "file.metadataTrack",
    note: "Metadata samples that overlap the video's: zeroing them would damage the video, so refused.",
    input: withGps(gpsTrack("meta", "gpmd", { sizes: [16], chunks: [ref(0, 24)] })),
  });
  add({
    name: "mp4-meta-outside-mdat",
    kind: "mp4",
    expect: "file.metadataTrack",
    note: "Metadata samples that point outside every mdat (here into ftyp).",
    input: withGps(gpsTrack("meta", "gpmd", { sizes: [8], chunks: [4] })),
  });
  add({
    name: "mp4-meta-bad-tables",
    kind: "mp4",
    expect: "file.malformed",
    note: "A metadata track declaring 4 billion samples: over maxVideoSamples, refused whatever the track.",
    input: withGps(gpsTrack("meta", "gpmd", { sizes: [], chunks: [ref(0, 32)], constantSize: 1, count: 0xffffffff })),
  });
  add({
    name: "mp4-meta-fragmented",
    kind: "mp4",
    expect: "file.metadataTrack",
    note: "A fragmented file: metadata samples in fragments are not located, so refused.",
    input: withGps(gpsTrack("meta", "gpmd"), "iso5", box("moof", fullBox("mfhd", 0, be32(1))), mdat(16)),
  });
  {
    // Shaped like an iPhone .mov: QuickTime handlers (a second hdlr, dhlr/alis, in minf), video,
    // audio and a mebx metadata track with GPS samples, interleaved in one mdat; udta with ©xyz.
    const keys = box("keys", fullBox("mdta", 0, be32(1), box("keyd", enc("mdtacom.apple.quicktime.location.ISO6709"))));
    const video = trak(
      1920,
      1080,
      "vide",
      visualEntry("hvc1", 1920, 1080),
      tkhd(1920, 1080),
      { sizes: [40, 30], chunks: [ref(0, 0)] },
      true,
    );
    const audio = trak(
      0,
      0,
      "soun",
      box("mp4a", new Uint8Array(6), be16(1), new Uint8Array(20)),
      tkhd(0, 0),
      { sizes: [20, 20], chunks: [ref(0, 70)] },
      true,
    );
    const meta = trak(
      0,
      0,
      "meta",
      box("mebx", new Uint8Array(6), be16(1), keys),
      tkhd(0, 0),
      { sizes: [32], chunks: [ref(0, 110)] },
      true,
    );
    const samples = cat(nalSample(40, HEVC_IDR), nalSample(30, HEVC_TRAIL), filler(40, 2), enc("+53.3498-006.2603+010.000/GPS-01"));
    add({
      name: "mov-iphone",
      kind: "mp4",
      expect: "ok",
      note: "An iPhone-shaped .mov: the minf hdlr does not hide the video, the GPS samples are zeroed, udta and Apple meta go.",
      input: mp4(ftyp("qt  "), box("wide"), box("mdat", samples), box("moov", mvhd(), video, audio, meta, box("udta", XYZ), appleMeta)),
    });
  }
  add({
    name: "mov-minf-hdlr",
    kind: "mp4",
    expect: "ok",
    note: "QuickTime's second hdlr (dhlr/alis under minf) is not the track's handler.",
    input: mp4(
      ftyp("qt  "),
      box("moov", mvhd(), trak(640, 480, "vide", visualEntry("avc1", 640, 480), tkhd(640, 480), undefined, true)),
      mdat(32),
    ),
  });
  add({
    name: "mp4-hidden-track-size",
    kind: "mp4",
    expect: "file.dimensionsTooLarge",
    note: "A second, non-video track whose avc1 entry is 16000 x 16000: every visual sample entry is checked.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(640, 360), trak(1, 1, "xxxx", visualEntry("avc1", 16000, 16000), tkhd(1, 1))), mdat(32)),
  });
  add({
    name: "mp4-tkhd-zero",
    kind: "mp4",
    expect: "file.malformed",
    note: "A video track declaring 0 x 0 in tkhd.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(640, 360, "vide", visualEntry("avc1", 640, 360), tkhd(0, 0))), mdat(64)),
  });
  add({
    name: "mp4-stsd-zero",
    kind: "mp4",
    expect: "file.malformed",
    note: "A video sample entry declaring 0 x 0.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(640, 360, "vide", visualEntry("avc1", 0, 0))), mdat(64)),
  });
  add({
    name: "mp4-stsd-bomb",
    kind: "mp4",
    expect: "file.dimensionsTooLarge",
    note: "A small tkhd over a 30000 x 30000 sample entry: decoders use the entry.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(640, 360, "vide", visualEntry("avc1", 30000, 30000))), mdat(64)),
  });
  add({
    name: "mp4-audio-only",
    kind: "mp4",
    expect: "file.noVideo",
    note: "No video track.",
    input: mp4(
      ftyp(),
      box("moov", mvhd(), trak(0, 0, "soun", box("mp4a", new Uint8Array(6), be16(1), new Uint8Array(20)), tkhd(0, 0))),
      mdat(64),
    ),
  });
  add({
    name: "mp4-side-boxes",
    kind: "mp4",
    expect: "ok",
    note: "wide, emsg, pdin and sidx become zeroed free boxes of the same size.",
    input: mp4(
      ftyp(),
      box("pdin", enc("payload-1")),
      box("moov", mvhd(), trak(640, 360)),
      box("sidx", enc("payload-2")),
      box("emsg", enc("payload-3")),
      box("wide"),
      mdat(64),
    ),
  });
  add({
    name: "mp4-unreferenced-mdat",
    kind: "mp4",
    expect: "ok",
    note: "A second mdat that no chunk offset points into is zeroed and renamed free.",
    input: mp4(ftyp(), box("moov", mvhd(), trak(640, 360)), mdat(64), box("mdat", cat(enc("<html>"), ZIP))),
  });
  add({
    name: "mp4-fragmented",
    kind: "mp4",
    expect: "ok",
    note: "An mdat right after a moof belongs to that fragment and is kept; every byte of both mdats is a sample, so nothing changes.",
    input: mp4(
      ftyp("iso5"),
      box(
        "moov",
        mvhd(),
        trak(640, 360, "vide", visualEntry("avc1", 640, 360), tkhd(640, 360, 1), { sizes: [32], chunks: [ref(0, 0)] }),
        MVEX,
      ),
      box("mdat", nalSample(32, H264_IDR)),
      fragment(1, [nalSample(48, H264_P)]),
    ),
  });
  {
    // Containers nested inside a video track's edit list: 16 levels below moov is the most allowed.
    const nest = (levels: number) => {
      let inner: Uint8Array = fullBox("elst", 0, be32(0));
      for (let i = 0; i < levels; i++) inner = box("edts", inner);
      return inner;
    };
    const deepTrak = (levels: number) => {
      const t = trak(640, 360);
      return box("trak", t.subarray(8), nest(levels));
    };
    // moov (level 1) > trak (2) > edts... : 14 edts reach level 16.
    add({
      name: "mp4-nesting-16",
      kind: "mp4",
      expect: "ok",
      note: "Boxes nested 16 levels below the top: accepted.",
      input: mp4(ftyp(), box("moov", mvhd(), deepTrak(14)), mdat(64)),
    });
    add({
      name: "mp4-nesting-17",
      kind: "mp4",
      expect: "file.malformed",
      note: "17 levels: refused, the same in every implementation, before any stack runs out.",
      input: mp4(ftyp(), box("moov", mvhd(), deepTrak(15)), mdat(64)),
    });
  }

  // Declared sample counts must not drive memory: a fixed-size stsz can declare millions of samples.
  {
    const constantTrack = (count: number, chunk: number, size = 1) =>
      trak(640, 360, "vide", visualEntry("avc1", 640, 360), tkhd(640, 360), {
        sizes: [],
        chunks: [chunk],
        constantSize: size,
        count,
        perChunk: count,
      });
    add({
      name: "mp4-amp-capped",
      kind: "mp4",
      expect: "file.malformed",
      note: "Two tracks declaring 600 000 one-byte samples each: over maxVideoSamples (1 000 000), refused before anything is built from the count.",
      input: mp4(
        ftyp(),
        box("moov", mvhd(), constantTrack(600_000, ref(0, 0)), constantTrack(600_000, ref(0, 0)), gpsTrack("meta", "gpmd")),
        gpsMdat(),
      ),
    });
    add({
      name: "mp4-amp-outside-mdat",
      kind: "mp4",
      expect: "file.malformed",
      note: "A video track whose 1000 declared bytes run past its 64-byte mdat: its samples cannot be located, so the file is refused, whatever its GPS track.",
      input: mp4(
        ftyp(),
        box("moov", mvhd(), constantTrack(1000, ref(0, 0)), gpsTrack("meta", "gpmd", { sizes: [8], chunks: [ref(0, 56)] })),
        mdat(64),
      ),
    });
    add({
      name: "mp4-meta-chunked-video",
      kind: "mp4",
      expect: "ok",
      note: "A video in three chunks of two fixed-size samples (2-byte NAL lengths), GPS after it: zeroed, the video untouched.",
      input: mp4(
        ftyp(),
        box(
          "moov",
          mvhd(),
          trak(640, 360, "vide", visualEntry("avc1", 640, 360, avcC([H264_SPS], [H264_PPS], 2)), tkhd(640, 360), {
            sizes: [],
            chunks: [ref(0, 0), ref(0, 8), ref(0, 16)],
            constantSize: 4,
            count: 6,
            perChunk: 2,
          }),
          gpsTrack("meta", "gpmd"),
        ),
        box(
          "mdat",
          ...Array.from({ length: 6 }, () => lengthPrefixed(cat(H264_P, [0x9a]), 2)),
          filler(8, 8),
          enc("+53.3498-006.2603/GPS-SAMPLE-01+"),
        ),
      ),
    });
  }

  // Total decoded pixels of an animation (frames x canvas) are bounded before anything decodes.
  {
    const frames: Uint8Array[] = [];
    for (let i = 0; i < 300; i++) frames.push(cat(GCE, gifImage(1, 1)));
    add({
      name: "gif-animation-budget",
      kind: "gif",
      expect: "file.animationTooLarge",
      note: "300 frames on a 1000 x 1000 canvas: 300 MP to decode, over the 200 MP budget.",
      input: cat(gifHeader(1000, 1000), NETSCAPE, ...frames, [0x3b]),
    });
    add({
      name: "gif-animation-within-budget",
      kind: "gif",
      expect: "ok",
      note: "The same 300 frames on a 800 x 800 canvas: 192 MP.",
      input: cat(gifHeader(800, 800), NETSCAPE, ...frames, [0x3b]),
    });
    const fctl = (i: number) => chunk("fcTL", [...be32(i), ...be32(1), ...be32(1), ...be32(0), ...be32(0), 0, 1, 0, 10, 0, 0]);
    add({
      name: "png-animation-budget",
      kind: "png",
      expect: "file.animationTooLarge",
      note: "An APNG with 6 frames on an 8000 x 5000 canvas: 240 MP.",
      input: png(
        ihdr(8000, 5000),
        chunk("acTL", [...be32(6), ...be32(0)]),
        fctl(0),
        idat(4, 3),
        ...[1, 2, 3, 4, 5].map(fctl),
        chunk("IEND"),
      ),
    });
    add({
      name: "webp-animation-budget",
      kind: "webp",
      expect: "file.animationTooLarge",
      note: "An animated WebP with 6 frames on a 10000 x 4000 canvas: 240 MP.",
      input: riff(vp8x(0x02, 10000, 4000), riffChunk("ANIM", [0, 0, 0, 0, 0, 0]), ...[0, 1, 2, 3, 4, 5].map(() => anmf(8, 8))),
    });
  }

  // Payloads inside structures the sanitizer used to keep byte for byte (security review, L9).
  {
    const indexedIhdr = (w: number, h: number, depth: number, type: number) =>
      chunk("IHDR", [...be32(w), ...be32(h), depth, type, 0, 0, 0]);
    const indexedIdat = (w: number, h: number) =>
      chunk("IDAT", deflateSync(Uint8Array.from({ length: h * (w + 1) }, (_, i) => (i % (w + 1) === 0 ? 0 : i % 2))));
    const zipPalette = cat(ZIP, new Array((3 - (ZIP.length % 3)) % 3).fill(0));
    add({
      name: "png-plte-truecolor-zip",
      kind: "png",
      expect: "ok",
      note: "A truecolor picture's PLTE is only a suggestion: it is dropped, and the ZIP it held with it.",
      input: png(ihdr(4, 3), chunk("PLTE", zipPalette), idat(4, 3), chunk("IEND")),
    });
    add({
      name: "png-plte-indexed",
      kind: "png",
      expect: "ok",
      note: "An indexed picture keeps its palette of 2 entries.",
      input: png(indexedIhdr(4, 3, 8, 3), chunk("PLTE", [0, 0, 0, 255, 255, 255]), indexedIdat(4, 3), chunk("IEND")),
    });
    add({
      name: "png-plte-too-many-entries",
      kind: "png",
      expect: "file.malformed",
      note: "A 1-bit indexed picture can use 2 colours; a PLTE of 4 is refused.",
      input: png(
        indexedIhdr(8, 1, 1, 3),
        chunk("PLTE", filler(12, 3)),
        chunk("IDAT", deflateSync(Uint8Array.from([0, 0x55]))),
        chunk("IEND"),
      ),
    });
    add({
      name: "png-plte-not-whole-entries",
      kind: "png",
      expect: "file.malformed",
      note: "A PLTE that is not a whole number of RGB entries is refused.",
      input: png(indexedIhdr(4, 3, 8, 3), chunk("PLTE", [0, 0, 0, 255]), indexedIdat(4, 3), chunk("IEND")),
    });
    add({
      name: "png-plte-grayscale",
      kind: "png",
      expect: "file.malformed",
      note: "A grayscale picture may not have a PLTE.",
      input: png(indexedIhdr(4, 3, 8, 0), chunk("PLTE", [0, 0, 0]), chunk("IDAT", deflateSync(new Uint8Array(15))), chunk("IEND")),
    });

    const subBlocks = (data: Uint8Array) => {
      const out: number[] = [];
      for (let i = 0; i < data.length; i += 255) {
        const part = data.subarray(i, i + 255);
        out.push(part.length, ...part);
      }
      return out;
    };
    add({
      name: "gif-gce-extra-blocks",
      kind: "gif",
      expect: "ok",
      note: "A graphic control extension is exactly one 4-byte block: sub-blocks after it (a ZIP) are dropped.",
      input: cat(gifHeader(2, 2), [0x21, 0xf9, 4, 0x04, 10, 0, 0], subBlocks(ZIP), [0], gifImage(), [0x3b]),
    });
    add({
      name: "gif-trailing-gce",
      kind: "gif",
      expect: "ok",
      note: "A graphic control extension that no image follows controls nothing: it is dropped (with the XMP it held).",
      input: cat(
        gifHeader(2, 2),
        GCE,
        gifImage(),
        [0x21, 0xf9, 4, 0x04, 10, 0, 0],
        subBlocks(enc("<x:xmpmeta GPS 53.3498/>")),
        [0],
        [0x3b],
      ),
    });
    add({
      name: "gif-gce-wrong-size",
      kind: "gif",
      expect: "file.malformed",
      note: "A graphic control extension whose block is not 4 bytes is refused.",
      input: cat(gifHeader(2, 2), [0x21, 0xf9, 5, 0x04, 10, 0, 0, 0, 0], gifImage(), [0x3b]),
    });
    add({
      name: "gif-netscape-extra-blocks",
      kind: "gif",
      expect: "ok",
      note: "The looping extension keeps its one 3-byte block; sub-blocks after it (a ZIP) are dropped.",
      input: cat(gifHeader(2, 2), [0x21, 0xff, 11], enc("NETSCAPE2.0"), [3, 1, 0, 0], subBlocks(ZIP), [0], GCE, gifImage(), [0x3b]),
    });

    add({
      name: "gif-gce-before-extension",
      kind: "gif",
      expect: "ok",
      note: "A graphic control extension still controls the image that follows a dropped comment between them.",
      input: cat(gifHeader(2, 2), GCE, [0x21, 0xfe], subBlocks(enc("hello")), [0], gifImage(), [0x3b]),
    });
    {
      // An ANMF whose last chunk (VP8 of 15 bytes) has no pad byte inside the frame: an odd ANMF size.
      const vp8Odd = cat(enc("VP8 "), le32(15), [0x50, 0x02, 0x00, 0x9d, 0x01, 0x2a, ...le16(16), ...le16(8)], filler(5, 2));
      const frameBody = cat([0, 0, 0, 0, 0, 0, ...le24(15), ...le24(7), 100, 0, 0, 0], vp8Odd);
      const oddFrame = cat(enc("ANMF"), le32(frameBody.length), frameBody, [0]);
      add({
        name: "webp-anmf-odd-size",
        kind: "webp",
        expect: "ok",
        note: "A frame of odd size (its VP8 unpadded) is rebuilt with the pad inside it, and the next frame stays aligned.",
        input: riff(vp8x(0x02, 16, 8), riffChunk("ANIM", [0, 0, 0, 0, 0, 0]), oddFrame, anmf(16, 8)),
      });
    }
    const exifChunk = riffChunk("EXIF", exif(1).subarray(10));
    add({
      name: "webp-anmf-nested-exif",
      kind: "webp",
      expect: "ok",
      note: "A frame holds an optional ALPH and its VP8 or VP8L: an EXIF (with GPS) nested in it is dropped.",
      input: riff(
        vp8x(0x02, 16, 8),
        riffChunk("ANIM", [0, 0, 0, 0, 0, 0]),
        riffChunk("ANMF", cat([0, 0, 0, 0, 0, 0, ...le24(15), ...le24(7), 100, 0, 0, 0], vp8(16, 8, 10), exifChunk)),
        anmf(16, 8),
      ),
    });
  }

  // WebM: only DocType webm, VP8 or VP9 video, Opus or Vorbis audio; every frame's own size is
  // checked against the limits, not just the track's; nothing hides in Chapters, SeekHead or the
  // EBML header (security review, M6 and L9-L10).
  {
    const cluster = (...blocks: Uint8Array[]) => elUnknown(CLUSTER_ID, el([0xe7], [0]), ...blocks);
    const header = (docType: string, ...more: Uint8Array[]) =>
      el(
        [0x1a, 0x45, 0xdf, 0xa3],
        el([0x42, 0x86], [1]),
        el([0x42, 0xf7], [1]),
        el([0x42, 0x82], enc(docType)),
        el([0x42, 0x87], [4]),
        el([0x42, 0x85], [2]),
        ...more,
      );
    add({
      name: "webm-matroska-doctype",
      kind: "webm",
      expect: "file.malformed",
      note: "A Matroska file (DocType matroska) with 'webm' hidden in a Void to pass the sniffer.",
      input: webmWith(header("matroska", el([0xec], enc("webm"))), videoTracks("V_VP8", 64, 48), cluster(block(vp8Keyframe(64, 48)))),
    });
    for (const [name, codec] of [
      ["webm-codec-avc", "V_MPEG4/ISO/AVC"],
      ["webm-codec-av1", "V_AV1"],
      ["webm-codec-missing", ""],
    ] as const) {
      add({
        name,
        kind: "webm",
        expect: "file.malformed",
        note: `A video track whose codec is not VP8 or VP9 (${codec || "none"}).`,
        input: webmWith(EBML, videoTracks(codec, 64, 48), cluster(block(vp8Keyframe(64, 48)))),
      });
    }
    add({
      name: "webm-content-encodings",
      kind: "webm",
      expect: "file.malformed",
      note: "Compressed or encrypted frames (ContentEncodings) could hide the frame headers.",
      input: webmWith(
        EBML,
        videoTracks("V_VP8", 64, 48, el([0x6d, 0x80], el([0x62, 0x40], el([0x50, 0x34], el([0x42, 0x54], [3]))))),
        cluster(block(vp8Keyframe(64, 48))),
      ),
    });
    add({
      name: "webm-vp8-keyframe",
      kind: "webm",
      expect: "ok",
      note: "A VP8 keyframe declaring the track's own size.",
      input: webmWith(EBML, videoTracks("V_VP8", 64, 48), cluster(block(vp8Keyframe(64, 48)), simpleBlock(2))),
    });
    add({
      name: "webm-vp8-stream-bomb",
      kind: "webm",
      expect: "file.dimensionsTooLarge",
      note: "The track says 64 x 48; its VP8 keyframe says 16383 x 16383, which is what a decoder allocates.",
      input: webmWith(EBML, videoTracks("V_VP8", 64, 48), cluster(block(vp8Keyframe(16383, 16383)))),
    });
    add({
      name: "webm-vp9-stream-bomb",
      kind: "webm",
      expect: "file.dimensionsTooLarge",
      note: "The track says 64 x 48; its VP9 keyframe says 16384 x 16384.",
      input: webmWith(EBML, videoTracks("V_VP9", 64, 48), cluster(block(vp9Keyframe(16384, 16384)))),
    });
    add({
      name: "webm-blockgroup-stream-bomb",
      kind: "webm",
      expect: "file.dimensionsTooLarge",
      note: "The same in a BlockGroup's Block instead of a SimpleBlock.",
      input: webmWith(EBML, videoTracks("V_VP8", 64, 48), cluster(el([0xa0], el([0xa1], [0x81, 0, 0, 0], vp8Keyframe(16383, 16383))))),
    });
    add({
      name: "webm-block-undeclared-track",
      kind: "webm",
      expect: "file.malformed",
      note: "A block for track 2, which Tracks does not declare.",
      input: webmWith(EBML, videoTracks("V_VP8", 64, 48), cluster(block(vp8Keyframe(64, 48)), block(vp8Keyframe(16383, 16383), 2))),
    });
    add({
      name: "webm-laced-video",
      kind: "webm",
      expect: "file.malformed",
      note: "Video frames are never laced; a laced video block could hide a frame from the check.",
      input: webmWith(
        EBML,
        videoTracks("V_VP8", 64, 48),
        cluster(block(cat([1, 10], vp8Keyframe(64, 48), vp8Keyframe(16383, 16383)), 1, 0x82)),
      ),
    });
    add({
      name: "webm-chapters",
      kind: "webm",
      expect: "ok",
      note: "Chapters (titles a visitor never sees, or a ZIP) become a Void of the same length.",
      input: webmWith(
        EBML,
        videoTracks("V_VP8", 64, 48),
        el(
          [0x10, 0x43, 0xa7, 0x70],
          el([0x45, 0xb9], el([0xb6], el([0x73, 0xc4], [1]), el([0x80], el([0x85], enc("Home, 53.3498 -6.2603"))))),
        ),
        cluster(block(vp8Keyframe(64, 48))),
      ),
    });
    add({
      name: "webm-seekhead-payload",
      kind: "webm",
      expect: "file.malformed",
      note: "A SeekHead holds Seek entries (an id and a position) and nothing else: here a ZIP.",
      input: webmWith(
        EBML,
        el(
          [0x11, 0x4d, 0x9b, 0x74],
          el([0x4d, 0xbb], el([0x53, 0xab], [0x16, 0x54, 0xae, 0x6b]), el([0x53, 0xac], [0x40])),
          el([0x4f, 0x01], ZIP),
        ),
        videoTracks("V_VP8", 64, 48),
        cluster(block(vp8Keyframe(64, 48))),
      ),
    });
    add({
      name: "webm-seekhead-ok",
      kind: "webm",
      expect: "ok",
      note: "A SeekHead of Seek entries is kept.",
      input: webmWith(
        EBML,
        el([0x11, 0x4d, 0x9b, 0x74], el([0x4d, 0xbb], el([0x53, 0xab], [0x16, 0x54, 0xae, 0x6b]), el([0x53, 0xac], [0x40]))),
        videoTracks("V_VP8", 64, 48),
        cluster(block(vp8Keyframe(64, 48))),
      ),
    });
    add({
      name: "webm-ebml-header-payload",
      kind: "webm",
      expect: "file.malformed",
      note: "The EBML header holds its known fields and nothing else: here a ZIP in an unknown element.",
      input: webmWith(header("webm", el([0x4f, 0x01], ZIP)), videoTracks("V_VP8", 64, 48), cluster(block(vp8Keyframe(64, 48)))),
    });
    add({
      name: "webm-doctype-twice",
      kind: "webm",
      expect: "file.malformed",
      note: "DocType matroska, then DocType webm: each header field may appear once.",
      input: webmWith(header("matroska", el([0x42, 0x82], enc("webm"))), videoTracks("V_VP8", 64, 48), cluster(block(vp8Keyframe(64, 48)))),
    });
    add({
      name: "webm-tracknumber-huge",
      kind: "webm",
      expect: "file.malformed",
      note: "A TrackNumber of 2^53, past what every implementation reads exactly: at most 2^32 - 1.",
      input: webmWith(
        EBML,
        el(
          [0x16, 0x54, 0xae, 0x6b],
          el(
            [0xae],
            el([0xd7], [0x20, 0, 0, 0, 0, 0, 0]),
            el([0x83], [1]),
            el([0x86], enc("V_VP8")),
            el([0xe0], el([0xb0], be16(64)), el([0xba], be16(48))),
          ),
        ),
        cluster(el([0xa3], [0x01, 0x20, 0, 0, 0, 0, 0, 1, 0, 0, 0x80], vp8Keyframe(16383, 16383))),
      ),
    });
    add({
      name: "webm-muxer-payload",
      kind: "webm",
      expect: "file.malformed",
      note: "A WritingApp holding a ZIP: muxer names are kept, so they may be at most 64 bytes.",
      input: webmWith(
        EBML,
        el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], be32(1000000).slice(1)), el([0x57, 0x41], enc("Chrome"), ZIP)),
        videoTracks("V_VP8", 64, 48),
        cluster(block(vp8Keyframe(64, 48))),
      ),
    });
    {
      // Every element the allow-lists keep (Title and DateUTC aside, which are zeroed), so each
      // implementation's lists are checked byte for byte.
      const u = (id: number[], v: number) => el(id, [v]);
      const video = el(
        [0xe0],
        ...[
          [0x9a],
          [0x9d],
          [0x53, 0xb8],
          [0x53, 0xc0],
          [0x54, 0xaa],
          [0x54, 0xbb],
          [0x54, 0xcc],
          [0x54, 0xdd],
          [0x54, 0xb2],
          [0x54, 0xb3],
        ].map((id) => u(id, 0)),
        el([0xb0], be16(64)),
        el([0xba], be16(48)),
        el([0x54, 0xb0], be16(64)),
        el([0x54, 0xba], be16(48)),
        el([0x2e, 0xb5, 0x24], enc("I420")),
        el([0x2f, 0xb5, 0x23], be32(0x3f800000)),
        el([0x23, 0x83, 0xe3], be32(0x41f00000)),
        el([0x55, 0xb0], u([0x55, 0xb1], 1)),
        el([0x76, 0x70], u([0x76, 0x71], 0)),
      );
      const entry = (number: number, type: number, codec: string, ...more: Uint8Array[]) =>
        el(
          [0xae],
          u([0xd7], number),
          el([0x73, 0xc5], filler(8, number)),
          u([0x83], type),
          ...[
            [0xb9],
            [0x88],
            [0x55, 0xaa],
            [0x55, 0xab],
            [0x55, 0xac],
            [0x55, 0xad],
            [0x55, 0xae],
            [0x55, 0xaf],
            [0x9c],
            [0x6d, 0xe7],
            [0x6d, 0xf8],
            [0x55, 0xee],
          ].map((id) => u(id, 1)),
          el([0x23, 0xe3, 0x83], be32(33333333)),
          el([0x23, 0x4e, 0x7a], be32(16666666)),
          el([0x22, 0xb5, 0x9c], enc("eng")),
          el([0x22, 0xb5, 0x9d], enc("en-IE")),
          el([0x86], enc(codec)),
          el([0x56, 0xaa], be32(6500000)),
          el([0x56, 0xbb], be32(80000000)),
          ...more,
        );
      const audio = el(
        [0xe1],
        el([0xb5], be32(0x473b8000)),
        el([0x78, 0xb5], be32(0x473b8000)),
        u([0x9f], 2),
        u([0x62, 0x64], 16),
        u([0x52, 0xf1], 0),
      );
      const opusHead = cat(enc("OpusHead"), [1, 2, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0]);
      add({
        name: "webm-allowed-children",
        kind: "webm",
        expect: "ok",
        note: "Every Info, TrackEntry, Video, Audio and BlockGroup child a player needs, in a video and an audio track: unchanged.",
        input: webmWith(
          EBML,
          el(
            [0x15, 0x49, 0xa9, 0x66],
            el([0x2a, 0xd7, 0xb1], be32(1000000).slice(1)),
            el([0x44, 0x89], be32(0x447a0000)),
            el([0x4d, 0x80], enc("libwebm-0.3.0.0")),
            el([0x57, 0x41], enc("Chrome")),
          ),
          el(
            [0x16, 0x54, 0xae, 0x6b],
            entry(1, 1, "V_VP8", el([0x63, 0xa2], [0]), video),
            entry(2, 2, "A_OPUS", el([0x63, 0xa2], opusHead), audio),
          ),
          cluster(
            el(
              [0xa0],
              el([0xa1], [0x81, 0, 0, 0], vp8Keyframe(64, 48)),
              u([0x9b], 33),
              u([0xfa], 0),
              el([0xfb], [0xff]),
              u([0x75, 0xa2], 0),
            ),
            el([0xa3], [0x82, 0, 0, 0x80], [0xfc], filler(20, 6)),
          ),
        ),
      });
    }
    add({
      name: "webm-cues",
      kind: "webm",
      expect: "ok",
      note: "Cues (a seek index a player can do without, here holding a ZIP) become a Void of the same length.",
      input: webmWith(
        EBML,
        videoTracks("V_VP8", 64, 48),
        cluster(block(vp8Keyframe(64, 48))),
        el([0x1c, 0x53, 0xbb, 0x6b], el([0xbb], el([0xb3], [0]), el([0xb7], el([0xf7], [1]), el([0xf1], [0x40]))), el([0x4f, 0x01], ZIP)),
      ),
    });
    add({
      name: "webm-unknown-children",
      kind: "webm",
      expect: "ok",
      note: "Elements a player does not need in Info, Tracks, TrackEntry (a track Name), Video and BlockGroup (BlockAdditions) become Voids of the same length.",
      input: webmWith(
        EBML,
        el(
          [0x16, 0x54, 0xae, 0x6b],
          el(
            [0xae],
            el([0xd7], [1]),
            el([0x83], [1]),
            el([0x86], enc("V_VP8")),
            el([0x53, 0x6e], enc("Home, 53.3498 -6.2603")),
            el([0xe0], el([0xb0], be16(64)), el([0xba], be16(48)), el([0x4f, 0x01], ZIP)),
          ),
          el([0x4f, 0x02], ZIP),
        ),
        cluster(
          el([0xa0], el([0xa1], [0x81, 0, 0, 0], vp8Keyframe(64, 48)), el([0x75, 0xa1], el([0xa6], el([0xee], [1]), el([0xa5], ZIP)))),
        ),
      ),
    });
  }

  // MP4: video is H.264 (avc1, avc3 with an avcC) or HEVC (hvc1, hev1 with an hvcC) and nothing
  // else; every SPS, in the sample entry or in a sample, is read for its size; every sample of a
  // video track is a run of length-prefixed NAL units; mdat bytes that no sample covers are zeroed,
  // in fragments too (security review, M5); subtitle and text tracks are zeroed like GPS; ftyp and
  // styp hold brands only; prft and unknown boxes in the movie and fragment structure become zeroed
  // free boxes.
  {
    const avc = [nalSample(20, H264_IDR), nalSample(12, H264_P)];
    const hevc = [nalSample(20, HEVC_IDR), nalSample(12, HEVC_TRAIL)];
    /** A key sample carrying its parameter sets in band, as avc3 and hev1 allow. */
    const avcKey = (sps: Uint8Array) => cat(lengthPrefixed(sps), lengthPrefixed(H264_PPS), nalSample(24, H264_IDR));
    const hevcKey = (sps: Uint8Array) =>
      cat(lengthPrefixed(HEVC_VPS), lengthPrefixed(sps), lengthPrefixed(HEVC_PPS), nalSample(24, HEVC_IDR));
    const H264_BOMB = craftedH264Sps(16384, 16384);
    const HEVC_BOMB = craftedHevcSps(16384, 16384);
    /** A 64 x 48 movie: one video track with `entry` and `tables`, then one mdat of `data`. */
    const videoFile = (entry: Uint8Array, tables: Tables, ...data: Uint8Array[]) =>
      mp4(ftyp(), box("moov", mvhd(), trak(64, 48, "vide", entry, tkhd(64, 48), tables)), box("mdat", ...data));
    const inOneChunk = (samples: Uint8Array[]): Tables => ({ sizes: samples.map((x) => x.length), chunks: [ref(0, 0)] });
    const withSamples = (entry: Uint8Array, samples: Uint8Array[]) => videoFile(entry, inOneChunk(samples), ...samples);
    /** A dashcam's GPS record inside the mdat ('free' 'GPS ' and an NMEA sentence), as Novatek writes them. */
    const gpsRecord = (n: number) => {
      const nmea = enc(`$GPRMC,12000${n}.000,A,5320.988,N,00615.618,W,0.0,0.0,121126,,,A*6C`);
      return cat(be32(12 + nmea.length), enc("freeGPS "), nmea);
    };
    const STYP = box("styp", enc("msdh"), be32(0), enc("msdhmsix"));

    for (const [name, type, config, note] of [
      [
        "mp4-codec-av01",
        "av01",
        box("av1C", [0x81, 0x00, 0x0c, 0x00]),
        "An AV1 video track: only H.264 and HEVC streams are read for their size.",
      ],
      ["mp4-codec-vp09", "vp09", fullBox("vpcC", 1, [0, 10, 0x82, 2, 2, 2, 0, 0]), "A VP9 video track in MP4."],
      ["mp4-codec-mp4v", "mp4v", fullBox("esds", 0, filler(24, 6)), "An MPEG-4 Part 2 video track."],
      [
        "mp4-codec-encv",
        "encv",
        cat(avcC(), box("sinf", box("frma", enc("avc1")), fullBox("schm", 0, enc("cenc"), be32(0x10000)))),
        "An encrypted video track: its samples, in-band SPS included, cannot be read.",
      ],
      ["mp4-avc1-no-avcc", "avc1", null, "An avc1 entry without its avcC."],
      [
        "mp4-avc1-no-sps",
        "avc1",
        avcC([]),
        "An avc1 whose avcC holds no SPS: avc1 keeps its parameter sets in the entry, so one is required.",
      ],
      ["mp4-hvc1-no-sps", "hvc1", hvcC([HEVC_VPS, HEVC_PPS]), "An hvc1 whose hvcC holds no SPS."],
      ["mp4-hev1-avcc", "hev1", avcC(), "An hev1 entry carrying an avcC instead of an hvcC."],
    ] as const) {
      const samples = type === "hvc1" || type === "hev1" ? hevc : avc;
      add({ name, kind: "mp4", expect: "file.malformed", note, input: withSamples(visualEntry(type, 64, 48, config), samples) });
    }
    for (const [name, entry, samples, note] of [
      [
        "mp4-avcc-sps-bomb",
        visualEntry("avc1", 64, 48, avcC([H264_SPS, H264_BOMB])),
        avc,
        "tkhd and avc1 say 64 x 48; the avcC's second SPS says 16384 x 16384, which is what a decoder allocates.",
      ],
      [
        "mp4-hvcc-sps-bomb",
        visualEntry("hvc1", 64, 48, hvcC([HEVC_VPS, HEVC_SPS, HEVC_BOMB, HEVC_PPS])),
        hevc,
        "The same with a second SPS in the hvcC.",
      ],
      [
        "mp4-avc3-inband-sps-bomb",
        visualEntry("avc3", 64, 48, avcC([], [])),
        [avcKey(H264_BOMB), avc[1] as Uint8Array],
        "An avc3 track (parameter sets in band) whose first sample carries an SPS declaring 16384 x 16384.",
      ],
      [
        "mp4-hev1-inband-sps-bomb",
        visualEntry("hev1", 64, 48, hvcC([])),
        [hevcKey(HEVC_BOMB), hevc[1] as Uint8Array],
        "The same in an hev1 track.",
      ],
    ] as const) {
      add({ name, kind: "mp4", expect: "file.dimensionsTooLarge", note, input: withSamples(entry, [...samples]) });
    }
    add({
      name: "mp4-avc3-inband-sps",
      kind: "mp4",
      expect: "ok",
      note: "An avc3 track with an empty avcC whose first sample carries the real 64 x 48 SPS and PPS: unchanged.",
      input: withSamples(visualEntry("avc3", 64, 48, avcC([], [])), [avcKey(H264_SPS), avc[1] as Uint8Array]),
    });
    add({
      name: "mp4-nal-overrun",
      kind: "mp4",
      expect: "file.malformed",
      note: "A 12-byte sample whose NAL unit claims 40 bytes.",
      input: withSamples(visualEntry("avc1", 64, 48), [avc[0] as Uint8Array, cat(be32(40), H264_P, filler(7, 5))]),
    });
    add({
      name: "mp4-tables-unlocatable",
      kind: "mp4",
      expect: "file.malformed",
      note: "stsz lists 2 samples, stsc puts 3 in the one chunk: the samples cannot be located, so the unused bytes cannot be found.",
      input: videoFile(visualEntry("avc1", 64, 48), { ...inOneChunk(avc), perChunk: 3 }, ...avc),
    });
    add({
      name: "mp4-mdat-zip-after-samples",
      kind: "mp4",
      expect: "ok",
      note: "A ZIP inside a stretched mdat, after the last sample: zeroed, the mdat keeps its length.",
      input: videoFile(visualEntry("avc1", 64, 48), inOneChunk(avc), ...avc, ZIP),
    });
    add({
      name: "mp4-mdat-freegps",
      kind: "mp4",
      expect: "ok",
      note: "A dashcam's 'freeGPS ' records between the samples, in the mdat but in no sample: zeroed.",
      input: videoFile(
        visualEntry("avc1", 64, 48),
        { sizes: avc.map((x) => x.length), chunks: [ref(0, 0), ref(0, 20 + gpsRecord(1).length)], perChunk: 1 },
        avc[0] as Uint8Array,
        gpsRecord(1),
        avc[1] as Uint8Array,
        gpsRecord(2),
      ),
    });
    {
      // tfhd: base_data_offset (absolute) and default_sample_size 20; the first trun starts at the
      // base, the second at data_offset past it, after a GPS record; a ZIP after the last sample.
      const record = gpsRecord(1);
      const head = cat(ftyp("iso5"), fragmentedMoov());
      const moof = (base: number) =>
        box(
          "moof",
          fullBox("mfhd", 0, be32(1)),
          box(
            "traf",
            flaggedBox("tfhd", 0x000011, be32(1), be32(0), be32(base), be32(20)),
            flaggedBox("trun", 0, be32(1)),
            flaggedBox("trun", 0x000001, be32(1), be32(20 + record.length)),
          ),
        );
      add({
        name: "mp4-fragmented-freegps-zip",
        kind: "mp4",
        expect: "ok",
        note: "A fragment's mdat with a GPS record between its two samples and a ZIP after them, located through tfhd and trun: zeroed.",
        input: cat(head, moof(head.length + moof(0).length + 8), box("mdat", nalSample(20, H264_IDR), record, nalSample(20, H264_P), ZIP)),
      });
    }
    add({
      name: "mp4-fragmented-avc",
      kind: "mp4",
      expect: "ok",
      note: "A fragmented file as ffmpeg writes it, styp before each fragment: every mdat byte is a sample, nothing changes.",
      input: cat(ftyp("iso5"), fragmentedMoov(), STYP, fragment(1, avc), STYP, fragment(2, [nalSample(16, H264_P), nalSample(24, H264_P)])),
    });
    add({
      name: "mp4-fragmented-sps-bomb",
      kind: "mp4",
      expect: "file.dimensionsTooLarge",
      note: "An avc3 track whose first fragment's sample carries an SPS declaring 16384 x 16384.",
      input: cat(ftyp("iso5"), fragmentedMoov(visualEntry("avc3", 64, 48, avcC([], []))), fragment(1, [avcKey(H264_BOMB)])),
    });
    for (const [name, handler, entry] of [
      ["mp4-text-tx3g", "sbtl", "tx3g"],
      ["mp4-text-c608", "clcp", "c608"],
    ] as const) {
      add({
        name,
        kind: "mp4",
        expect: "ok",
        note: `A ${entry} track (handler ${handler}) whose samples hold the location as text: zeroed like a GPS track.`,
        input: withGps(gpsTrack(handler, entry)),
      });
    }
    const movie640 = (...more: Uint8Array[]) => box("moov", mvhd(), trak(640, 360), ...more);
    add({
      name: "mp4-ftyp-payload",
      kind: "mp4",
      expect: "file.malformed",
      note: "An ftyp holding a ZIP after its brands: more than 64 bytes of payload.",
      input: mp4(box("ftyp", enc("isom"), be32(0x200), enc("isomiso2mp41"), ZIP), movie640(), mdat(64)),
    });
    add({
      name: "mp4-ftyp-14-brands",
      kind: "mp4",
      expect: "ok",
      note: "An ftyp of 64 bytes, the most allowed: major brand, minor version and 14 compatible brands.",
      input: mp4(
        box("ftyp", enc("isom"), be32(0x200), enc("isomiso2iso4iso5iso6avc1mp41mp42dashmsdhmsixcmfccmf2M4V ")),
        movie640(),
        mdat(64),
      ),
    });
    add({
      name: "mp4-styp-payload",
      kind: "mp4",
      expect: "file.malformed",
      note: "A segment type box holding a ZIP after its brands.",
      input: cat(ftyp("iso5"), fragmentedMoov(), box("styp", enc("msdh"), be32(0), enc("msdhmsix"), ZIP), fragment(1, avc)),
    });
    add({
      name: "mp4-prft",
      kind: "mp4",
      expect: "ok",
      note: "A producer reference time box (the wall-clock time of recording) becomes a zeroed free box.",
      input: mp4(
        ftyp(),
        movie640(),
        fullBox("prft", 1, be32(1), [0xec, 0xa0, 0x2b, 0x5e, 0x80, 0, 0, 0], be32(0), be32(0x3a980)),
        mdat(64),
      ),
    });
    add({
      name: "mp4-unknown-in-moov",
      kind: "mp4",
      expect: "ok",
      note: "An unknown box ('zzzz', holding a ZIP) inside moov becomes a zeroed free box.",
      input: mp4(ftyp(), movie640(box("zzzz", ZIP)), mdat(64)),
    });
    // A decoder takes a picture codec from the sample entry whatever the handler says (ffmpeg's
    // mov demuxer makes any non-audio track with an avc1 entry a video stream).
    add({
      name: "mp4-nonvide-sps-bomb",
      kind: "mp4",
      expect: "file.dimensionsTooLarge",
      note: "A second track with handler 'abcd' and an avc1 entry whose avcC SPS says 16384 x 16384.",
      input: mp4(
        ftyp(),
        box(
          "moov",
          mvhd(),
          trak(64, 48, "vide", visualEntry("avc1", 64, 48), tkhd(64, 48), inOneChunk(avc)),
          trak(64, 48, "abcd", visualEntry("avc1", 64, 48, avcC([H264_BOMB])), tkhd(64, 48), { sizes: [], chunks: [] }),
        ),
        box("mdat", ...avc),
      ),
    });
    add({
      name: "mp4-nonvide-codec",
      kind: "mp4",
      expect: "file.malformed",
      note: "A second track with handler 'abcd' and an AV1 entry: only H.264 and HEVC are read for their size.",
      input: mp4(
        ftyp(),
        box(
          "moov",
          mvhd(),
          trak(64, 48, "vide", visualEntry("avc1", 64, 48), tkhd(64, 48), inOneChunk(avc)),
          trak(64, 48, "abcd", visualEntry("av01", 64, 48, box("av1C", [0x81, 0x00, 0x0c, 0x00])), tkhd(64, 48), { sizes: [], chunks: [] }),
        ),
        box("mdat", ...avc),
      ),
    });
    {
      // A track without a tkhd has no track_ID; a tfhd naming track 0 must not reach it.
      const file = cat(
        ftyp("iso5"),
        box(
          "moov",
          mvhd(),
          trak(64, 48, "vide", visualEntry("avc1", 64, 48), tkhd(64, 48, 1), { sizes: [], chunks: [] }),
          trak(0, 0, "soun", box("Opus", new Uint8Array(6), be16(1)), new Uint8Array(0), { sizes: [], chunks: [] }),
          MVEX,
        ),
        fragment(1, avc),
      );
      const tfhd = Buffer.from(file.buffer, file.byteOffset, file.length).indexOf("tfhd");
      file.set(be32(0), tfhd + 8);
      add({
        name: "mp4-tfhd-track-zero",
        kind: "mp4",
        expect: "file.malformed",
        note: "A fragment for track_ID 0, which no track can have.",
        input: file,
      });
    }
    add({
      name: "mp4-meta-fragmented-empty",
      kind: "mp4",
      expect: "ok",
      note: "A fragmented file with a GPS track that has no samples at all: nothing to zero, so kept.",
      input: cat(
        ftyp("iso5"),
        box(
          "moov",
          mvhd(),
          trak(64, 48, "vide", visualEntry("avc1", 64, 48), tkhd(64, 48, 1), { sizes: [], chunks: [] }),
          gpsTrack("meta", "gpmd", { sizes: [], chunks: [] }),
          MVEX,
        ),
        fragment(1, avc),
      ),
    });
  }

  return cases;
}

/**
 * Pictures of about `bytes` bytes made of the smallest parts a parser keeps, the security review's
 * heap blow-up inputs: a JPEG of restart markers, a GIF of empty graphic-control extensions, a
 * WebP of empty ALPH chunks, and a PNG of empty IDAT chunks between dropped ones.
 */
export function manyParts(kind: "jpeg" | "gif" | "webp" | "png", bytes: number): Uint8Array {
  const repeat = (unit: number[], count: number) => {
    const out = new Uint8Array(unit.length * count);
    for (let i = 0; i < count; i++) out.set(unit, i * unit.length);
    return out;
  };
  if (kind === "jpeg") {
    const head = [0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0];
    const tail = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0xd9];
    return cat(head, repeat([0xff, 0xd0], Math.floor(bytes / 2)), tail);
  }
  if (kind === "gif") {
    const head = [...enc("GIF89a"), 1, 0, 1, 0, 0, 0, 0];
    const tail = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b];
    return cat(head, repeat([0x21, 0xf9, 4, 0, 0, 0, 0, 0], Math.floor(bytes / 8)), tail);
  }
  if (kind === "png") {
    // IDAT (kept) and tEXt (dropped) alternate, each empty: the kept parts are never adjacent.
    const idatEmpty = [...be32(0), ...enc("IDAT"), ...be32(crc32(enc("IDAT")))];
    const textEmpty = [...be32(0), ...enc("tEXt"), ...be32(crc32(enc("tEXt")))];
    return png(ihdr(1, 1), idat(1, 1), repeat([...idatEmpty, ...textEmpty], Math.floor(bytes / 24)), chunk("IEND"));
  }
  const alph = [...enc("ALPH"), 0, 0, 0, 0];
  return riff(vp8x(0x10, 1, 1), repeat(alph, Math.floor(bytes / 8)), vp8l(1, 1));
}

/**
 * A video track declaring 2^32 - 1 samples of 2^32 - 1 bytes in one chunk at the start of a small
 * mdat, and a GPS sample over its first bytes: only refusable with `maxVideoSamples` raised to 2^32
 * or more, where a 64-bit product of size and count overflows. Both servers must find the video's
 * samples cannot be located (file.malformed), never wrap round to a negative length.
 */
export function overflowingSampleTable(): Uint8Array {
  const big = 0xffffffff;
  return mp4(
    ftyp(),
    box(
      "moov",
      mvhd(),
      trak(640, 360, "vide", visualEntry("avc1", 640, 360), tkhd(640, 360), {
        sizes: [],
        chunks: [ref(0, 0)],
        constantSize: big,
        count: big,
        perChunk: big,
      }),
      trak(0, 0, "meta", box("gpmd", new Uint8Array(6), be16(1)), tkhd(0, 0), { sizes: [8], chunks: [ref(0, 0)] }),
    ),
    mdat(64),
  );
}
