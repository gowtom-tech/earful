// The picture size a video stream itself declares, which is what a decoder allocates, for the
// decompression-bomb check: a container can say 64 x 48 while its frames say 16384 x 16384.
// VP8 (RFC 6386 9.1), VP9 (bitstream spec 6.2 and Annex B), H.264 (ITU-T H.264 7.3.2.1.1) and
// HEVC (ITU-T H.265 7.3.2.2.1 and 7.3.3). Internal: not part of the package's API.

/** A stream that cannot be read: refused as a damaged file. */
export class MalformedStream extends Error {}

/** A picture's width and height in pixels. */
export interface FrameSize {
  width: number;
  height: number;
}

const malformed = (): never => {
  throw new MalformedStream("malformed video stream");
};

/** Reads bits most significant first, and refuses to read past the end. */
class BitReader {
  #at = 0;
  readonly #bits: number;

  constructor(private readonly data: Uint8Array) {
    this.#bits = data.length * 8;
  }

  bit(): number {
    if (this.#at >= this.#bits) malformed();
    const value = ((this.data[this.#at >>> 3] as number) >>> (7 - (this.#at & 7))) & 1;
    this.#at++;
    return value;
  }

  /** `count` bits (at most 32) as an unsigned number. */
  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) value = value * 2 + this.bit();
    return value;
  }

  skip(count: number): void {
    if (this.#at + count > this.#bits) malformed();
    this.#at += count;
  }

  /** An unsigned Exp-Golomb code; more than 31 leading zeros is malformed. */
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0) if (++zeros > 31) malformed();
    return 2 ** zeros - 1 + this.bits(zeros);
  }

  /** A signed Exp-Golomb code. */
  se(): number {
    const code = this.ue();
    return code % 2 === 1 ? (code + 1) / 2 : -(code / 2);
  }
}

// --- VP8 ---------------------------------------------------------------------------------------

/** A VP8 keyframe's size; null for an inter frame, which cannot change it. */
export function vp8FrameSize(frame: Uint8Array): FrameSize | null {
  if (frame.length < 3) malformed();
  if (((frame[0] as number) & 1) === 1) return null;
  if (frame.length < 10 || frame[3] !== 0x9d || frame[4] !== 0x01 || frame[5] !== 0x2a) malformed();
  const width = ((frame[6] as number) | ((frame[7] as number) << 8)) & 0x3fff;
  const height = ((frame[8] as number) | ((frame[9] as number) << 8)) & 0x3fff;
  return { width, height };
}

// --- VP9 ---------------------------------------------------------------------------------------

/**
 * The sizes a VP9 frame declares, or every frame of a superframe: keyframes, intra-only frames and
 * inter frames that give an explicit size. An inter frame that takes its size from a reference, or
 * one that shows an existing frame, declares none.
 */
export function vp9FrameSizes(frame: Uint8Array): FrameSize[] {
  if (frame.length === 0) malformed();
  const frames = vp9Superframe(frame) ?? [frame];
  const sizes: FrameSize[] = [];
  for (const f of frames) {
    const size = vp9FrameSize(f);
    if (size) sizes.push(size);
  }
  return sizes;
}

/** The frames of a superframe (Annex B), or null when `data` is a single frame. */
function vp9Superframe(data: Uint8Array): Uint8Array[] | null {
  const marker = data[data.length - 1] as number;
  if ((marker & 0xe0) !== 0xc0) return null;
  const count = (marker & 7) + 1;
  const width = ((marker >>> 3) & 3) + 1;
  const indexLength = 2 + count * width;
  if (indexLength > data.length || data[data.length - indexLength] !== marker) return null;
  const frames: Uint8Array[] = [];
  let at = 0;
  let p = data.length - indexLength + 1;
  for (let i = 0; i < count; i++) {
    let size = 0;
    for (let k = 0; k < width; k++) size += (data[p++] as number) * 256 ** k;
    if (size === 0) malformed();
    frames.push(data.subarray(at, at + size));
    at += size;
  }
  if (at + indexLength !== data.length) malformed();
  return frames;
}

const VP9_SYNC = 0x498342;

/** One VP9 frame's uncompressed header, as far as its size. */
function vp9FrameSize(frame: Uint8Array): FrameSize | null {
  const r = new BitReader(frame);
  if (r.bits(2) !== 2) malformed();
  const low = r.bit();
  const profile = low + 2 * r.bit();
  if (profile === 3 && r.bit() !== 0) malformed();
  if (r.bit() === 1) return null; // show_existing_frame
  const keyframe = r.bit() === 0;
  const showFrame = r.bit();
  const errorResilient = r.bit();
  if (keyframe) {
    if (r.bits(24) !== VP9_SYNC) malformed();
    vp9ColorConfig(r, profile);
    return vp9Size(r);
  }
  return vp9NonKeyFrameSize(r, profile, showFrame, errorResilient);
}

/** A non-key frame: an intra-only frame states its size; an inter frame states one only when no reference gives it. */
function vp9NonKeyFrameSize(r: BitReader, profile: number, showFrame: number, errorResilient: number): FrameSize | null {
  const intraOnly = showFrame === 0 ? r.bit() : 0;
  if (errorResilient === 0) r.skip(2); // reset_frame_context
  if (intraOnly === 1) {
    if (r.bits(24) !== VP9_SYNC) malformed();
    if (profile > 0) vp9ColorConfig(r, profile);
    r.skip(8); // refresh_frame_flags
    return vp9Size(r);
  }
  r.skip(8 + 3 * 4); // refresh_frame_flags; ref_frame_idx and sign_bias for each of 3 references
  for (let i = 0; i < 3; i++) if (r.bit() === 1) return null; // found_ref: the size of a reference
  return vp9Size(r);
}

const vp9Size = (r: BitReader): FrameSize => ({ width: r.bits(16) + 1, height: r.bits(16) + 1 });

function vp9ColorConfig(r: BitReader, profile: number): void {
  if (profile >= 2) r.skip(1); // ten_or_twelve_bit
  const sRgb = r.bits(3) === 7;
  const subsampled = profile === 1 || profile === 3;
  if (!sRgb)
    r.skip(subsampled ? 4 : 1); // color_range, then subsampling_x, subsampling_y, reserved
  else if (subsampled) r.skip(1); // reserved_zero
}

// --- H.264 and HEVC ------------------------------------------------------------------------------

/** The RBSP of a NAL unit after its `header` bytes: emulation-prevention bytes (00 00 03) removed. */
function rbsp(nal: Uint8Array, header: number): Uint8Array {
  const out = new Uint8Array(nal.length);
  let n = 0;
  let zeros = 0;
  for (let i = header; i < nal.length; i++) {
    const byte = nal[i] as number;
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    out[n++] = byte;
  }
  return out.subarray(0, n);
}

/** Profiles whose SPS carries chroma format, bit depths and scaling matrices. */
const H264_HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

/** An H.264 SPS NAL unit's coded size, in whole macroblocks (what a decoder allocates). */
export function h264SpsSize(nal: Uint8Array): FrameSize {
  if (nal.length < 1 || ((nal[0] as number) & 0x1f) !== 7) malformed();
  const r = new BitReader(rbsp(nal, 1));
  const profile = r.bits(8);
  r.skip(16); // constraint flags, reserved, level_idc
  r.ue(); // seq_parameter_set_id
  if (H264_HIGH_PROFILES.has(profile)) h264ChromaAndScaling(r);
  r.ue(); // log2_max_frame_num_minus4
  h264PicOrderCount(r);
  r.ue(); // max_num_ref_frames
  r.skip(1); // gaps_in_frame_num_value_allowed_flag
  const widthInMbs = r.ue() + 1;
  const heightInMapUnits = r.ue() + 1;
  const frameMbsOnly = r.bit();
  return { width: widthInMbs * 16, height: (2 - frameMbsOnly) * heightInMapUnits * 16 };
}

function h264ChromaAndScaling(r: BitReader): void {
  const chroma = r.ue();
  if (chroma === 3) r.skip(1); // separate_colour_plane_flag
  r.ue(); // bit_depth_luma_minus8
  r.ue(); // bit_depth_chroma_minus8
  r.skip(1); // qpprime_y_zero_transform_bypass_flag
  if (r.bit() === 0) return; // seq_scaling_matrix_present_flag
  const lists = chroma === 3 ? 12 : 8;
  for (let i = 0; i < lists; i++) if (r.bit() === 1) h264ScalingList(r, i < 6 ? 16 : 64);
}

/** Skips a scaling list (7.3.2.1.1.1): deltas until the list ends or a delta makes the next scale 0. */
function h264ScalingList(r: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size && next !== 0; j++) {
    next = (last + r.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

function h264PicOrderCount(r: BitReader): void {
  const type = r.ue();
  if (type === 0) {
    r.ue(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (type === 1) {
    r.skip(1); // delta_pic_order_always_zero_flag
    r.se(); // offset_for_non_ref_pic
    r.se(); // offset_for_top_to_bottom_field
    const cycle = r.ue();
    if (cycle > 255) malformed();
    for (let i = 0; i < cycle; i++) r.se();
  } else if (type !== 2) {
    malformed();
  }
}

/** An HEVC SPS NAL unit's pic_width_in_luma_samples and pic_height_in_luma_samples. */
export function hevcSpsSize(nal: Uint8Array): FrameSize {
  if (nal.length < 2 || (((nal[0] as number) >>> 1) & 0x3f) !== 33) malformed();
  const r = new BitReader(rbsp(nal, 2));
  r.skip(4); // sps_video_parameter_set_id
  const subLayers = r.bits(3); // sps_max_sub_layers_minus1
  r.skip(1); // sps_temporal_id_nesting_flag
  hevcProfileTierLevel(r, subLayers);
  r.ue(); // sps_seq_parameter_set_id
  if (r.ue() === 3) r.skip(1); // chroma_format_idc; separate_colour_plane_flag
  const width = r.ue();
  const height = r.ue();
  return { width, height };
}

/** Skips profile_tier_level(1, maxSubLayersMinus1) (7.3.3). */
function hevcProfileTierLevel(r: BitReader, subLayers: number): void {
  r.skip(88 + 8); // the general profile (88 bits) and general_level_idc
  const profilePresent: boolean[] = [];
  const levelPresent: boolean[] = [];
  for (let i = 0; i < subLayers; i++) {
    profilePresent.push(r.bit() === 1);
    levelPresent.push(r.bit() === 1);
  }
  if (subLayers > 0) r.skip(2 * (8 - subLayers)); // reserved_zero_2bits
  for (let i = 0; i < subLayers; i++) {
    if (profilePresent[i]) r.skip(88);
    if (levelPresent[i]) r.skip(8);
  }
}
