import { readFileSync } from "node:fs";
import { craftedH264Sps, craftedHevcSps } from "@earful/test-support/corpus";
import { describe, expect, it } from "vitest";
import { h264SpsSize, hevcSpsSize, MalformedStream, vp8FrameSize, vp9FrameSizes } from "../src/codecs.js";

// Real streams from ffmpeg 7.1.1 (linuxserver/ffmpeg): libvpx, libvpx-vp9, libx264, libx265 on
// testsrc2. Expected sizes are the coded sizes a decoder allocates (ffprobe's coded_width and
// coded_height; for H.264, whole macroblocks).
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/codecs/${name}`, import.meta.url)));

/** The frames of an IVF file: a 32-byte file header, then a 12-byte header before each frame. */
function ivfFrames(name: string): Uint8Array[] {
  const b = fixture(name);
  const frames: Uint8Array[] = [];
  for (let p = 32; p + 12 <= b.length; ) {
    const size = (b[p] as number) | ((b[p + 1] as number) << 8) | ((b[p + 2] as number) << 16) | ((b[p + 3] as number) << 24);
    frames.push(b.subarray(p + 12, p + 12 + size));
    p += 12 + size;
  }
  return frames;
}

/** The NAL units of an Annex B stream, start codes removed. */
function nalUnits(name: string): Uint8Array[] {
  const b = fixture(name);
  const starts: number[] = [];
  for (let i = 0; i + 3 <= b.length; i++) if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) starts.push(i + 3);
  return starts.map((s, k) => {
    let end = k + 1 < starts.length ? (starts[k + 1] as number) - 3 : b.length;
    while (end > s && b[end - 1] === 0) end--; // a four-byte start code's leading zero
    return b.subarray(s, end);
  });
}

const h264Sps = (name: string) => nalUnits(name).find((n) => ((n[0] as number) & 0x1f) === 7) as Uint8Array;
const hevcSps = (name: string) => nalUnits(name).find((n) => (((n[0] as number) >> 1) & 0x3f) === 33) as Uint8Array;

/** Writes bits most significant first, as VP9's uncompressed header is read. */
function bits(...fields: [value: number, width: number][]): Uint8Array {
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
  // Room for the rest of a header and a compressed body the size check never reads.
  return Uint8Array.from([...out, ...new Array(16).fill(0)]);
}

/** A VP9 superframe: the frames, then the index (marker, little-endian sizes, marker). */
function superframe(...frames: Uint8Array[]): Uint8Array {
  const marker = 0xc0 | (3 << 3) | (frames.length - 1); // 4 bytes per size
  const sizes = frames.flatMap((f) => [f.length & 0xff, (f.length >> 8) & 0xff, (f.length >> 16) & 0xff, f.length >>> 24]);
  return Uint8Array.from([...frames.flatMap((f) => [...f]), marker, ...sizes, marker]);
}

describe("vp8FrameSize", () => {
  it.each([
    ["vp8-64x48.ivf", 64, 48],
    ["vp8-1920x1080.ivf", 1920, 1080],
  ])("reads a keyframe's size: %s", (name, width, height) => {
    expect(vp8FrameSize(ivfFrames(name)[0] as Uint8Array)).toEqual({ width, height });
  });

  it("answers null for an inter frame, which cannot change the size", () => {
    expect(vp8FrameSize(ivfFrames("vp8-64x48.ivf")[1] as Uint8Array)).toBeNull();
  });

  it("reads the 14-bit size and ignores the 2 scaling bits", () => {
    const key = Uint8Array.from(ivfFrames("vp8-64x48.ivf")[0] as Uint8Array);
    key.set([0xff, 0xff, 0xff, 0xff], 6); // width and height 16383, scale 3
    expect(vp8FrameSize(key)).toEqual({ width: 16383, height: 16383 });
  });

  it("refuses a keyframe without the start code, or too short to hold its size", () => {
    const key = Uint8Array.from(ivfFrames("vp8-64x48.ivf")[0] as Uint8Array);
    key[3] = 0;
    expect(() => vp8FrameSize(key)).toThrow(MalformedStream);
    expect(() => vp8FrameSize((ivfFrames("vp8-64x48.ivf")[0] as Uint8Array).subarray(0, 8))).toThrow(MalformedStream);
    expect(() => vp8FrameSize(new Uint8Array(2))).toThrow(MalformedStream);
  });
});

describe("vp9FrameSizes", () => {
  it.each([
    ["vp9-p0-64x48.ivf", 64, 48],
    ["vp9-p1-64x48.ivf", 64, 48],
    ["vp9-p2-100x60.ivf", 100, 60],
  ])("reads a keyframe's size in every profile's colour config: %s", (name, width, height) => {
    expect(vp9FrameSizes(ivfFrames(name)[0] as Uint8Array)).toEqual([{ width, height }]);
  });

  it("answers no size for an inter frame that takes its size from a reference", () => {
    for (const name of ["vp9-p0-64x48.ivf", "vp9-p1-64x48.ivf", "vp9-p2-100x60.ivf"]) {
      expect(vp9FrameSizes(ivfFrames(name)[1] as Uint8Array), name).toEqual([]);
    }
  });

  it("reads every frame of a superframe", () => {
    const [key, inter] = ivfFrames("vp9-p0-64x48.ivf") as [Uint8Array, Uint8Array];
    expect(vp9FrameSizes(superframe(key, inter))).toEqual([{ width: 64, height: 48 }]);
    expect(vp9FrameSizes(superframe(key, key))).toEqual([
      { width: 64, height: 48 },
      { width: 64, height: 48 },
    ]);
  });

  it("refuses a superframe index whose sizes do not add up to the frame", () => {
    const [key, inter] = ivfFrames("vp9-p0-64x48.ivf") as [Uint8Array, Uint8Array];
    const bad = superframe(key, inter);
    bad[bad.length - 2] = 0x7f; // the last size's top byte
    expect(() => vp9FrameSizes(bad)).toThrow(MalformedStream);
  });

  it("reads an intra-only frame's size (profile 0)", () => {
    const intraOnly = bits(
      [0b10, 2], // frame_marker
      [0, 1], // profile_low_bit
      [0, 1], // profile_high_bit
      [0, 1], // show_existing_frame
      [1, 1], // frame_type: non-key
      [0, 1], // show_frame
      [0, 1], // error_resilient_mode
      [1, 1], // intra_only
      [0, 2], // reset_frame_context
      [0x498342, 24], // frame_sync_code
      [0xff, 8], // refresh_frame_flags
      [16383, 16], // frame_width_minus_1
      [16383, 16], // frame_height_minus_1
    );
    expect(vp9FrameSizes(intraOnly)).toEqual([{ width: 16384, height: 16384 }]);
  });

  it("reads the explicit size of an inter frame that changes resolution", () => {
    const resized = bits(
      [0b10, 2],
      [0, 1],
      [0, 1],
      [0, 1], // show_existing_frame
      [1, 1], // non-key
      [1, 1], // show_frame (so no intra_only bit)
      [0, 1], // error_resilient_mode
      [0, 2], // reset_frame_context
      [0x01, 8], // refresh_frame_flags
      [0, 3],
      [0, 1], // LAST: ref_frame_idx, sign_bias
      [1, 3],
      [0, 1], // GOLDEN
      [2, 3],
      [0, 1], // ALTREF
      [0, 1],
      [0, 1],
      [0, 1], // found_ref, three times: none
      [9999, 16], // frame_width_minus_1
      [4999, 16], // frame_height_minus_1
    );
    expect(vp9FrameSizes(resized)).toEqual([{ width: 10000, height: 5000 }]);
  });

  it("answers no size for a frame that shows an existing one", () => {
    expect(vp9FrameSizes(bits([0b10, 2], [0, 1], [0, 1], [1, 1], [3, 3]))).toEqual([]);
  });

  it("reads profile 3, which has a reserved bit after the profile", () => {
    const key = bits(
      [0b10, 2],
      [1, 1], // profile_low_bit
      [1, 1], // profile_high_bit: profile 3
      [0, 1], // reserved_zero
      [0, 1], // show_existing_frame
      [0, 1], // frame_type: key
      [1, 1], // show_frame
      [0, 1], // error_resilient_mode
      [0x498342, 24],
      [0, 1], // ten_or_twelve_bit
      [7, 3], // color_space: sRGB
      [0, 1], // reserved_zero (profile 1 or 3 with sRGB)
      [639, 16],
      [479, 16],
    );
    expect(vp9FrameSizes(key)).toEqual([{ width: 640, height: 480 }]);
  });

  it("refuses a wrong frame marker or a keyframe without the sync code", () => {
    const key = Uint8Array.from(ivfFrames("vp9-p0-64x48.ivf")[0] as Uint8Array);
    expect(() => vp9FrameSizes(Uint8Array.from([0x00, ...key.subarray(1)]))).toThrow(MalformedStream);
    const unsynced = Uint8Array.from(key);
    unsynced[1] = (unsynced[1] as number) ^ 0x10;
    expect(() => vp9FrameSizes(unsynced)).toThrow(MalformedStream);
    expect(() => vp9FrameSizes(new Uint8Array(0))).toThrow(MalformedStream);
  });
});

describe("h264SpsSize", () => {
  it.each([
    ["h264-baseline-64x48.264", 64, 48],
    ["h264-high-30x18.264", 32, 32],
    ["h264-cqm-1280x720.264", 1280, 720],
    ["h264-444-64x48.264", 64, 48],
    ["h264-high10-64x48.264", 64, 48],
  ])("reads the coded size, in whole macroblocks: %s", (name, width, height) => {
    expect(h264SpsSize(h264Sps(name))).toEqual({ width, height });
  });

  it("refuses an SPS that ends before its size, or a NAL unit that is not an SPS", () => {
    expect(() => h264SpsSize(h264Sps("h264-cqm-1280x720.264").subarray(0, 6))).toThrow(MalformedStream);
    const pps = nalUnits("h264-baseline-64x48.264").find((n) => ((n[0] as number) & 0x1f) === 8) as Uint8Array;
    expect(() => h264SpsSize(pps)).toThrow(MalformedStream);
  });
});

describe("hevcSpsSize", () => {
  it.each([
    ["hevc-main-64x48.hevc", 64, 48],
    ["hevc-main-1920x1080.hevc", 1920, 1080],
    ["hevc-main10-100x60.hevc", 104, 64],
    ["hevc-444-64x48.hevc", 64, 48],
  ])("reads pic_width and pic_height_in_luma_samples: %s", (name, width, height) => {
    expect(hevcSpsSize(hevcSps(name))).toEqual({ width, height });
  });

  it("refuses an SPS that ends before its size, or a NAL unit that is not an SPS", () => {
    expect(() => hevcSpsSize(hevcSps("hevc-main-64x48.hevc").subarray(0, 8))).toThrow(MalformedStream);
    const vps = nalUnits("hevc-main-64x48.hevc").find((n) => (((n[0] as number) >> 1) & 0x3f) === 32) as Uint8Array;
    expect(() => hevcSpsSize(vps)).toThrow(MalformedStream);
  });
});

describe("the corpus's crafted SPS", () => {
  it("declare the size they are built for", () => {
    expect(h264SpsSize(craftedH264Sps(16384, 16384))).toEqual({ width: 16384, height: 16384 });
    expect(h264SpsSize(craftedH264Sps(64, 48))).toEqual({ width: 64, height: 48 });
    expect(hevcSpsSize(craftedHevcSps(16384, 16384))).toEqual({ width: 16384, height: 16384 });
    expect(hevcSpsSize(craftedHevcSps(64, 48))).toEqual({ width: 64, height: 48 });
  });
});
