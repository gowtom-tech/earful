import { getHeapStatistics } from "node:v8";
import { corpus, manyParts, overflowingSampleTable, ZIP } from "@earful-dev/test-support/corpus";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/rules.js";
import { sanitizeStructure } from "../src/sanitize.js";
import { SAMPLE_MIN_SIZE, sampleFile } from "../src/testing.js";

const cases = new Map(corpus().map((c) => [c.name, c]));
const input = (name: string) => {
  const c = cases.get(name);
  if (!c) throw new Error(`no corpus case ${name}`);
  return c;
};
const sanitized = (name: string) => {
  const c = input(name);
  const result = sanitizeStructure(c.kind, c.input, DEFAULT_LIMITS, { skipDimensionLimits: c.skipDimensionLimits });
  if (!result.ok) throw new Error(`${name} was refused: ${result.error}`);
  return result;
};
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");
const ZIP_LENGTH = ZIP.length;

describe("sampleFile", () => {
  it.each(Object.keys(SAMPLE_MIN_SIZE) as (keyof typeof SAMPLE_MIN_SIZE)[])("builds %s files the sanitizer leaves alone", (kind) => {
    for (const size of [SAMPLE_MIN_SIZE[kind], 64, 256, 1000, 70_000].filter((n) => n >= SAMPLE_MIN_SIZE[kind])) {
      const bytes = sampleFile(kind, size);
      expect(bytes.length).toBe(size);
      const result = sanitizeStructure(kind, bytes, DEFAULT_LIMITS);
      expect(result.ok && Buffer.from(result.bytes).equals(Buffer.from(bytes))).toBe(true);
    }
  });

  it("refuses sizes it cannot build", () => {
    expect(() => sampleFile("png", 10)).toThrow(RangeError);
    expect(() => sampleFile("webp", 65)).toThrow(/even/);
  });
});

describe("PNG", () => {
  it("cuts a ZIP appended after IEND", () => {
    expect(Buffer.from(sanitized("png-appended-zip").bytes).equals(Buffer.from(input("png-clean").input))).toBe(true);
  });

  it("drops text, EXIF, time and private chunks, keeps colour and density", () => {
    const out = text(sanitized("png-metadata").bytes);
    for (const gone of ["tEXt", "zTXt", "iTXt", "eXIf", "tIME", "prVt", "GPS", "phone", "Jane"]) expect(out).not.toContain(gone);
    for (const kept of ["IHDR", "sRGB", "gAMA", "IDAT", "IEND"]) expect(out).toContain(kept);
    expect(out.endsWith("IEND\xaeB`\x82")).toBe(true);
  });

  it("reads the size and counts animation frames", () => {
    expect(sanitized("png-clean")).toMatchObject({ width: 4, height: 3, frames: 1 });
  });
});

describe("JPEG", () => {
  it("replaces the EXIF (with GPS) by the orientation alone", () => {
    const { bytes } = sanitized("jpeg-exif-gps");
    const out = text(bytes);
    expect(out).not.toContain("Phone");
    expect(bytes.length).toBeLessThan(input("jpeg-exif-gps").input.length);
    // SOI, then a 36-byte APP1 whose one IFD entry is Orientation (0x0112) = 6.
    expect([...bytes.subarray(0, 6)]).toEqual([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x22]);
    expect([...bytes.subarray(22, 24)]).toEqual([0x01, 0x12]);
    expect(bytes[31]).toBe(6);
  });

  it("writes no EXIF when the picture is upright", () => {
    expect(text(sanitized("jpeg-exif-upright").bytes)).not.toContain("Exif");
  });

  it("cuts a motion photo's video and XMP, puts the orientation after JFIF", () => {
    const { bytes } = sanitized("jpeg-motion-photo");
    const out = text(bytes);
    expect(out).not.toContain("ftyp");
    expect(out).not.toContain("xmpmeta");
    expect(out.slice(2, 6)).toBe("\xff\xe0\x00\x10");
    expect(out.slice(20, 24)).toBe("\xff\xe1\x00\x22");
    expect([...bytes.subarray(-2)]).toEqual([0xff, 0xd9]);
  });

  it("keeps ICC and Adobe segments, drops MPF, Photoshop, APP15 and comments", () => {
    const out = text(sanitized("jpeg-app-segments").bytes);
    expect(out).toContain("ICC_PROFILE");
    expect(out).toContain("Adobe");
    for (const gone of ["MPF", "Photoshop", "vendor", "Main St"]) expect(out).not.toContain(gone);
    expect(out.endsWith("\xff\xd9")).toBe(true);
  });

  it("keeps every scan of a progressive picture", () => {
    expect(Buffer.from(sanitized("jpeg-progressive").bytes).equals(Buffer.from(input("jpeg-progressive").input))).toBe(true);
  });
});

describe("GIF", () => {
  it("drops comments, plain text and XMP, keeps looping and both frames, cuts after the trailer", () => {
    const { bytes, frames } = sanitized("gif-comments");
    const out = text(bytes);
    for (const gone of ["Main St", "hello", "XMP", "PK"]) expect(out).not.toContain(gone);
    expect(out).toContain("NETSCAPE2.0");
    expect(frames).toBe(2);
    expect(bytes[bytes.length - 1]).toBe(0x3b);
  });
});

describe("WebP", () => {
  it("drops EXIF and XMP, clears their flags and rewrites the RIFF size", () => {
    const { bytes } = sanitized("webp-exif");
    const out = text(bytes);
    for (const gone of ["EXIF", "XMP ", "ABCD", "GPS"]) expect(out).not.toContain(gone);
    expect(out).toContain("ICCP");
    expect(Buffer.from(bytes).readUInt32LE(4)).toBe(bytes.length - 8);
    expect(bytes[20]).toBe(0x20); // VP8X flags: ICC only
  });

  it("keeps an animation's frames", () => {
    const result = sanitized("webp-animated");
    expect(result.frames).toBe(2);
    expect(text(result.bytes)).not.toContain("EXIF");
    expect(result.bytes[20]).toBe(0x02);
  });

  it("cuts bytes after the RIFF size", () => {
    expect(Buffer.from(sanitized("webp-appended").bytes).equals(Buffer.from(input("webp-clean").input))).toBe(true);
  });
});

describe("MP4", () => {
  it("turns location and metadata boxes into zeroed free boxes of the same size and cuts the tail", () => {
    const original = input("mp4-location").input;
    const { bytes, width, height } = sanitized("mp4-location");
    const out = text(bytes);
    expect(bytes.length).toBe(original.length - ZIP_LENGTH);
    for (const gone of ["\xa9xyz", "+53.3498", "XMP_", "udta", "com.apple", "leftover", "PK"]) expect(out).not.toContain(gone);
    // Everything outside the neutralised boxes is untouched, so sample offsets stay valid.
    expect(out.indexOf("mdat")).toBe(text(original).indexOf("mdat"));
    expect([width, height]).toEqual([1920, 1080]);
  });

  it("neutralises top-level uuid (XMP) and udta boxes", () => {
    const out = text(sanitized("mp4-uuid-xmp").bytes);
    expect(out).not.toContain("uuid");
    expect(out).not.toContain("xmpmeta");
    expect(out).not.toContain("+53");
  });
});

describe("WebM", () => {
  it("turns Tags into a Void of the same length and cuts after the Segment", () => {
    const original = input("webm-tags").input;
    const { bytes, width, height } = sanitized("webm-tags");
    expect(bytes.length).toBe(original.length - ZIP_LENGTH);
    expect(text(bytes)).not.toContain("LOCATION");
    expect(text(bytes)).not.toContain("+53");
    expect([width, height]).toEqual([640, 480]);
  });

  it("voids Attachments", () => {
    const out = text(sanitized("webm-attachments").bytes);
    expect(out).not.toContain("x.exe");
    expect(out).not.toContain("MZ");
  });

  it("cuts what follows a browser recording's last cluster", () => {
    const original = input("webm-recorder").input;
    const { bytes } = sanitized("webm-recorder");
    expect(bytes.length).toBe(original.length - ZIP_LENGTH);
    expect(text(bytes)).not.toContain("PK");
  });
});

describe("limits", () => {
  const limits = { ...DEFAULT_LIMITS, maxDimension: 3, maxPixels: 100, maxFrames: 1 };

  it("refuses a side over maxDimension, an area over maxPixels and frames over maxFrames", () => {
    expect(sanitizeStructure("png", input("png-clean").input, limits)).toEqual({ ok: false, error: "file.dimensionsTooLarge" });
    expect(sanitizeStructure("png", input("png-clean").input, { ...limits, maxDimension: 4, maxPixels: 11 })).toEqual({
      ok: false,
      error: "file.dimensionsTooLarge",
    });
    expect(sanitizeStructure("png", input("png-clean").input, { ...limits, maxDimension: 4, maxPixels: 12 }).ok).toBe(true);
    expect(sanitizeStructure("gif", input("gif-comments").input, { ...DEFAULT_LIMITS, maxFrames: 1 })).toEqual({
      ok: false,
      error: "file.tooManyFrames",
    });
  });

  it("checks video tracks too", () => {
    expect(sanitizeStructure("mp4", input("mp4-location").input, { ...DEFAULT_LIMITS, maxDimension: 1000 })).toEqual({
      ok: false,
      error: "file.dimensionsTooLarge",
    });
  });

  it("still cuts and strips when the limits are skipped", () => {
    const result = sanitizeStructure("png", input("png-header-bomb").input, DEFAULT_LIMITS, { skipDimensionLimits: true });
    expect(result).toMatchObject({ ok: true, width: 100000, height: 100000 });
  });
});

describe("security review findings", () => {
  const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  /** ftyp + moov holding `depth` nested empty trak boxes: the review's stack-overflow file. */
  const deeplyNested = (depth: number) => {
    const total = 8 + depth * 8;
    const out = new Uint8Array(20 + total);
    out.set([0, 0, 0, 20, ...new TextEncoder().encode("ftypisom"), 0, 0, 0, 0, ...new TextEncoder().encode("isom")]);
    out.set([...be32(total), ...new TextEncoder().encode("moov")], 20);
    for (let i = 0; i < depth; i++) out.set([...be32(total - 8 - i * 8), ...new TextEncoder().encode("trak")], 28 + i * 8);
    return out;
  };

  it("refuses 100 000 nested boxes as malformed, without exhausting the stack", () => {
    for (const depth of [17, 1000, 100_000]) {
      expect(sanitizeStructure("mp4", deeplyNested(depth), DEFAULT_LIMITS)).toEqual({ ok: false, error: "file.malformed" });
    }
  });

  it("drops a pHYs chunk carrying a ZIP, so nothing unzips from the result", () => {
    const out = text(sanitized("png-zip-in-phys").bytes);
    expect(out).not.toContain("pHYs");
    expect(out).not.toContain("PK");
  });

  it("keeps only chunks of their exact length", () => {
    const out = text(sanitized("png-chunk-lengths").bytes);
    expect(out).toContain("cHRM");
    expect(out).toContain("bKGD");
    for (const gone of ["gAMA", "sRGB", "tRNS"]) expect(out).not.toContain(gone);
  });

  it("writes IEND empty", () => {
    const { bytes } = sanitized("png-iend-data");
    expect([...bytes.subarray(-12)]).toEqual([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    expect(text(bytes)).not.toContain("html");
  });

  it("rewrites JFIF without its thumbnail and drops JFXX and other APP0s", () => {
    const thumb = sanitized("jpeg-jfif-thumbnail").bytes;
    expect([...thumb.subarray(0, 22)]).toEqual([
      0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 1, 0, 72, 0, 72, 0, 0, 0xff, 0xdb,
    ]);
    const out = text(sanitized("jpeg-jfxx").bytes);
    expect(out).not.toContain("JFXX");
    expect(out).not.toContain("AVI1");
    expect(text(sanitized("jpeg-adobe-length").bytes)).not.toContain("Adobe");
  });

  it("zeroes Void contents and the Info Title and DateUTC", () => {
    expect(text(sanitized("webm-void-payload").bytes)).not.toContain("script");
    const info = sanitized("webm-info-title-date");
    expect(text(info.bytes)).not.toContain("Main St");
    expect(text(info.bytes)).toContain("Chrome");
    expect(info.bytes.length).toBe(input("webm-info-title-date").input.length);
  });

  it("neutralises side boxes and mdats nothing points into, keeping referenced and fragment mdats", () => {
    const side = text(sanitized("mp4-side-boxes").bytes);
    for (const gone of ["pdin", "sidx", "emsg", "wide", "payload"]) expect(side).not.toContain(gone);
    const unreferenced = sanitized("mp4-unreferenced-mdat").bytes;
    expect(text(unreferenced)).not.toContain("html");
    expect(text(unreferenced)).not.toContain("PK");
    expect(text(unreferenced).split("mdat").length - 1).toBe(1);
    expect(Buffer.from(sanitized("mp4-fragmented").bytes).equals(Buffer.from(input("mp4-fragmented").input))).toBe(true);
  });

  it("zeroes metadata samples by default, keeps them only when allowed", () => {
    const gpmd = input("mp4-gpmd").input;
    const zeroed = sanitizeStructure("mp4", gpmd, DEFAULT_LIMITS);
    expect(zeroed.ok && text(zeroed.bytes)).not.toContain("+53.3498");
    const kept = sanitizeStructure("mp4", gpmd, DEFAULT_LIMITS, { allowMetadataTracks: true });
    expect(kept.ok && text(kept.bytes)).toContain("+53.3498");
  });
});

describe("re-review findings", () => {
  const mdatData = (bytes: Uint8Array) => {
    const at = text(bytes).indexOf("mdat");
    return { start: at + 4, size: new DataView(bytes.buffer, bytes.byteOffset).getUint32(at - 4) - 8 };
  };

  it("keeps an iPhone-shaped .mov: video and audio samples untouched, GPS samples and location boxes gone", () => {
    const original = input("mov-iphone").input;
    const { bytes, width, height } = sanitized("mov-iphone");
    expect([width, height]).toEqual([1920, 1080]);
    expect(bytes.length).toBe(original.length);
    const { start } = mdatData(original);
    // 70 bytes of video, 40 of audio, then 32 of GPS samples.
    expect(Buffer.from(bytes.subarray(start, start + 110)).equals(Buffer.from(original.subarray(start, start + 110)))).toBe(true);
    expect([...bytes.subarray(start + 110, start + 142)].every((v) => v === 0)).toBe(true);
    for (const gone of ["+53.3498", "\xa9xyz", "com.apple.quicktime.location.ISO6709+"]) expect(text(bytes)).not.toContain(gone);
    // The mebx sample entry (key names, not values) and every track stay.
    expect(text(bytes).split("trak").length - 1).toBe(3);
  });

  it("zeroes only the metadata samples, through stz2 and co64 too", () => {
    for (const name of ["mp4-gpmd", "mp4-camm", "mp4-mebx", "mp4-meta-handler", "mp4-meta-stz2", "mp4-meta-stz2-16"]) {
      const original = input(name).input;
      const { bytes } = sanitized(name);
      const { start } = mdatData(original);
      expect(Buffer.from(bytes.subarray(start, start + 32)).equals(Buffer.from(original.subarray(start, start + 32))), name).toBe(true);
      expect(text(bytes), name).not.toContain("+53.3498");
    }
  });

  it("refuses metadata it cannot zero safely, and keeps it intact when allowed", () => {
    for (const name of ["mp4-meta-overlap", "mp4-meta-outside-mdat", "mp4-meta-fragmented"]) {
      expect(sanitizeStructure("mp4", input(name).input, DEFAULT_LIMITS), name).toEqual({ ok: false, error: "file.metadataTrack" });
      expect(sanitizeStructure("mp4", input(name).input, DEFAULT_LIMITS, { allowMetadataTracks: true }).ok, name).toBe(true);
    }
  });

  it("bounds the pixels an animation decodes in all, configurably", () => {
    const gif = input("gif-animation-within-budget").input; // 300 frames x 800 x 800 = 192 MP
    expect(sanitizeStructure("gif", gif, DEFAULT_LIMITS).ok).toBe(true);
    expect(sanitizeStructure("gif", gif, { ...DEFAULT_LIMITS, maxAnimationPixels: 100_000_000 })).toEqual({
      ok: false,
      error: "file.animationTooLarge",
    });
    // A still picture is never an animation, whatever the budget.
    expect(sanitizeStructure("png", input("png-clean").input, { ...DEFAULT_LIMITS, maxAnimationPixels: 1 }).ok).toBe(true);
  });
});

describe("declared sample counts never drive memory or time", () => {
  /**
   * The review's amplification file: `tracks` video tracks, each one chunk of `samples` fixed-size
   * two-byte samples (a one-byte NAL unit behind a one-byte length, so every sample is read) at the
   * start of an mdat of 2 x `samples` bytes, plus a GPS track (so zeroing runs) whose one sample is
   * the mdat's last byte.
   */
  function amplified(tracks: number, samples: number): Uint8Array {
    const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    const box = (type: string, ...parts: number[][]) => {
      const body = parts.flat();
      return [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
    };
    const full = (type: string, ...parts: number[][]) => box(type, [0, 0, 0, 0], ...parts);
    // avcC: baseline, NAL lengths of one byte, libx264's 64 x 48 SPS and its PPS.
    const sps = [0x67, 0x42, 0xc0, 0x0a, 0xd9, 0x04, 0x7b, 0x01, 0x10, 0, 0, 3, 0, 0x10, 0, 0, 3, 1, 0x40, 0xf1, 0x22, 0x64, 0x80];
    const avcC = box("avcC", [1, 0x42, 0xc0, 0x0a, 0xfc, 0xe1, 0, sps.length], sps, [1, 0, 5, 0x68, 0xcb, 0x83, 0xcb, 0x20]);
    const visual = (w: number, h: number) =>
      box("avc1", new Array(6).fill(0), [0, 1], new Array(16).fill(0), [w >> 8, w & 0xff, h >> 8, h & 0xff], new Array(50).fill(0), avcC);
    const track = (handler: string, entry: number[], count: number, size: number, offset: number) =>
      box(
        "trak",
        full("tkhd", new Array(72).fill(0), u32(640 << 16), u32(480 << 16)),
        box(
          "mdia",
          full(
            "hdlr",
            [0, 0, 0, 0],
            [...handler].map((c) => c.charCodeAt(0)),
            new Array(12).fill(0),
          ),
          box(
            "minf",
            box(
              "stbl",
              full("stsd", u32(1), entry),
              full("stsz", u32(size), u32(count)),
              full("stsc", u32(1), u32(1), u32(count), u32(1)),
              full("stco", u32(1), u32(offset)),
            ),
          ),
        ),
      );
    const moov = (dataStart: number) =>
      box(
        "moov",
        ...Array.from({ length: tracks }, () => track("vide", visual(640, 480), samples, 2, dataStart)),
        track("meta", box("gpmd", new Array(6).fill(0), [0, 1]), 1, 1, dataStart + 2 * samples - 1),
      );
    const ftyp = box(
      "ftyp",
      [..."isom"].map((c) => c.charCodeAt(0)),
      u32(0),
      [..."isom"].map((c) => c.charCodeAt(0)),
    );
    const dataStart = ftyp.length + moov(0).length + 8;
    const head = Uint8Array.from([...ftyp, ...moov(dataStart), ...u32(2 * samples + 8), ...[..."mdat"].map((c) => c.charCodeAt(0))]);
    const out = new Uint8Array(head.length + 2 * samples).fill(0x09, head.length); // 0x09: an access unit delimiter
    for (let at = head.length; at < out.length; at += 2) out[at] = 1;
    out.set(head);
    return out;
  }

  const measure = (bytes: Uint8Array) => {
    const before = process.memoryUsage();
    const started = performance.now();
    const result = sanitizeStructure("mp4", bytes, DEFAULT_LIMITS);
    const after = process.memoryUsage();
    return { result, ms: performance.now() - started, grew: after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers };
  };

  it.each([
    [8, 8_000_000, "file.malformed"],
    [10, 1_000_000, "file.malformed"],
    [1, 1_000_000, "file.malformed"], // 1 000 001 samples with the GPS one
    [1, 900_000, "file.metadataTrack"],
    [100, 9000, "file.metadataTrack"],
  ])("%i tracks of %i two-byte samples: %s, quickly, without building per-sample state", (tracks, samples, error) => {
    const bytes = amplified(tracks, samples);
    const { result, ms, grew } = measure(bytes);
    expect(result).toEqual({ ok: false, error });
    expect(ms).toBeLessThan(1000);
    // Copies of the file (output, sorted runs) at most: nothing per declared sample.
    expect(grew).toBeLessThan(3 * bytes.length + 64 * 1024 * 1024);
  });
});

describe("pictures made of millions of tiny parts", () => {
  const MiB = 1024 * 1024;
  it.each(["jpeg", "gif", "webp", "png"] as const)("a 3 MiB %s keeps heap growth under 8x its size and stays fast", (kind) => {
    const bytes = manyParts(kind, 3 * MiB);
    // Committed heap (it grows to the peak and does not shrink at once) plus array buffers.
    const memory = () => getHeapStatistics().total_heap_size + process.memoryUsage().arrayBuffers;
    const before = memory();
    const result = sanitizeStructure(kind, bytes, DEFAULT_LIMITS);
    const grew = memory() - before;
    expect(result.ok ? "ok" : result.error).toBe("ok");
    expect(grew, `heap grew ${Math.round(grew / MiB)} MiB`).toBeLessThan(8 * bytes.length);
    // Time: the fastest of three runs, so a busy machine does not fail it but a slow parser does.
    let ms = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      sanitizeStructure(kind, bytes, DEFAULT_LIMITS);
      ms = Math.min(ms, performance.now() - started);
    }
    expect(ms).toBeLessThan(2000);
  });
});

describe("an owner raising maxVideoSamples", () => {
  it("still refuses a sample table whose size x count passes 2^64, instead of wrapping", () => {
    const limits = { ...DEFAULT_LIMITS, maxVideoSamples: 2 ** 40 };
    // Its samples cannot be located, so neither the GPS nor the unused mdat bytes can be zeroed.
    expect(sanitizeStructure("mp4", overflowingSampleTable(), limits)).toEqual({ ok: false, error: "file.malformed" });
  });
});

describe("payloads inside structures that used to be kept byte for byte", () => {
  it("drops a truecolor picture's PLTE, and the ZIP in it", () => {
    const out = text(sanitized("png-plte-truecolor-zip").bytes);
    expect(out).not.toContain("PLTE");
    expect(out).not.toContain("PK");
  });

  it("keeps an indexed picture's palette", () => {
    expect(text(sanitized("png-plte-indexed").bytes)).toContain("PLTE");
  });

  it("rewrites a graphic control extension as its one 4-byte block", () => {
    const out = sanitized("gif-gce-extra-blocks").bytes;
    expect(text(out)).not.toContain("PK");
    expect(text(out)).toContain("\x21\xf9\x04\x04\x0a\x00\x00\x00\x2c");
  });

  it("drops a graphic control extension that no image follows", () => {
    const out = text(sanitized("gif-trailing-gce").bytes);
    expect(out).not.toContain("GPS");
    expect(out.endsWith("\x00\x3b")).toBe(true);
    expect(out.split("\x21\xf9").length - 1).toBe(1);
  });

  it("rewrites the looping extension as its one 3-byte block", () => {
    const out = text(sanitized("gif-netscape-extra-blocks").bytes);
    expect(out).not.toContain("PK");
    expect(out).toContain("NETSCAPE2.0\x03\x01\x00\x00\x00\x21\xf9");
  });

  it("rebuilds an animation frame from its ALPH and VP8 or VP8L alone", () => {
    const result = sanitized("webp-anmf-nested-exif");
    const out = text(result.bytes);
    expect(out).not.toContain("EXIF");
    expect(out).not.toContain("Phone");
    const riffSize = new DataView(result.bytes.buffer, result.bytes.byteOffset).getUint32(4, true);
    expect(riffSize).toBe(result.bytes.length - 8);
  });
});

describe("WebP animation frames with odd-sized chunks", () => {
  const le32 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24];
  const le24 = (n: number) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
  const chunk = (type: string, data: number[]) => [
    ...Buffer.from(type, "latin1"),
    ...le32(data.length),
    ...data,
    ...(data.length % 2 ? [0] : []),
  ];
  const vp8 = chunk("VP8 ", [0x50, 0x02, 0x00, 0x9d, 0x01, 0x2a, 16, 0, 8, 0, 1, 2, 3, 4, 5]); // 15 bytes: odd
  const frame = (...inner: number[][]) => chunk("ANMF", [0, 0, 0, 0, 0, 0, ...le24(15), ...le24(7), 100, 0, 0, 0, ...inner.flat()]);
  const webp = (...chunks: number[][]) => {
    const body = [...Buffer.from("WEBP", "latin1"), ...chunks.flat()];
    return Uint8Array.from([...Buffer.from("RIFF", "latin1"), ...le32(body.length), ...body]);
  };
  const file = webp(
    chunk("VP8X", [0x12, 0, 0, 0, ...le24(15), ...le24(7)]),
    chunk("ANIM", [0, 0, 0, 0, 0, 0]),
    frame(chunk("ALPH", [0, 1, 2]), vp8), // a 3-byte ALPH: its pad byte comes before the VP8
    frame(vp8),
  );

  it("keeps the ALPH and VP8 of every frame, pad bytes included, byte for byte", () => {
    const result = sanitizeStructure("webp", file, DEFAULT_LIMITS);
    expect(result.ok).toBe(true);
    if (result.ok) expect(Buffer.from(result.bytes).equals(Buffer.from(file))).toBe(true);
  });
});

describe("picture rules: what must still be kept", () => {
  it("keeps a graphic control extension when a dropped comment stands between it and its image", () => {
    const out = text(sanitized("gif-gce-before-extension").bytes);
    expect(out).toContain("\x21\xf9\x04\x04\x0a\x00\x00\x00\x2c");
    expect(out).not.toContain("hello");
  });

  it("keeps the next frame aligned after a frame of odd size", () => {
    const result = sanitized("webp-anmf-odd-size");
    const view = new DataView(result.bytes.buffer, result.bytes.byteOffset);
    const firstSize = view.getUint32(12 + 18 + 6 + 8 + 4, true); // after RIFF/WEBP, VP8X (18), ANIM (14): the first ANMF's size
    const next = 12 + 18 + 14 + 8 + firstSize;
    expect(text(result.bytes.subarray(next, next + 4))).toBe("ANMF");
    expect(view.getUint32(4, true)).toBe(result.bytes.length - 8);
  });
});

describe("WebM codecs, frame sizes and side elements", () => {
  it.each(["webm-cues", "webm-unknown-children"])("voids what a player does not need in %s, keeping every offset", (name) => {
    const original = input(name).input;
    const { bytes } = sanitized(name);
    expect(bytes.length).toBe(original.length);
    const out = text(bytes);
    for (const gone of ["PK", "Home", "53.3498"]) expect(out).not.toContain(gone);
  });

  it("keeps every element a player needs, byte for byte", () => {
    expect(Buffer.from(sanitized("webm-allowed-children").bytes).equals(Buffer.from(input("webm-allowed-children").input))).toBe(true);
  });

  it("voids Chapters", () => {
    const out = text(sanitized("webm-chapters").bytes);
    expect(out).not.toContain("53.3498");
    expect(out).not.toContain("Home");
  });

  it("keeps a VP8 keyframe that declares the track's size, and a SeekHead of Seek entries", () => {
    expect(sanitized("webm-vp8-keyframe").ok).toBe(true);
    expect(text(sanitized("webm-seekhead-ok").bytes)).toContain("\x11\x4d\x9b\x74");
  });

  it.each([
    "webm-matroska-doctype",
    "webm-codec-avc",
    "webm-codec-av1",
    "webm-codec-missing",
    "webm-content-encodings",
    "webm-block-undeclared-track",
    "webm-laced-video",
    "webm-seekhead-payload",
    "webm-ebml-header-payload",
    "webm-doctype-twice",
    "webm-tracknumber-huge",
    "webm-muxer-payload",
  ])("refuses %s", (name) => {
    const c = input(name);
    expect(sanitizeStructure(c.kind, c.input, DEFAULT_LIMITS)).toEqual({ ok: false, error: "file.malformed" });
  });

  it.each(["webm-vp8-stream-bomb", "webm-vp9-stream-bomb", "webm-blockgroup-stream-bomb"])(
    "checks %s's frame size, not just the track's",
    (name) => {
      const c = input(name);
      expect(sanitizeStructure(c.kind, c.input, DEFAULT_LIMITS)).toEqual({ ok: false, error: "file.dimensionsTooLarge" });
    },
  );
});

describe("MP4 codecs, parameter sets, unused mdat bytes and side boxes", () => {
  const run = (name: string, options = {}) => {
    const c = input(name);
    return sanitizeStructure(c.kind, c.input, DEFAULT_LIMITS, options);
  };
  /** A file's top-level boxes. */
  const boxes = (bytes: Uint8Array) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const found: { type: string; start: number; end: number }[] = [];
    for (let at = 0; at + 8 <= bytes.length; ) {
      const size = view.getUint32(at);
      if (size < 8) break;
      found.push({ type: text(bytes.subarray(at + 4, at + 8)), start: at, end: at + size });
      at += size;
    }
    return found;
  };
  /**
   * Sanitizing `name` keeps the file's length and every byte outside the first mdat's data; inside
   * it, the `samples` (ranges from the start of the data) are kept and every other byte is zeroed.
   */
  const keepsOnlySamples = (name: string, samples: [start: number, end: number][]) => {
    const original = input(name).input;
    const { bytes } = sanitized(name);
    expect(bytes.length).toBe(original.length);
    const mdat = boxes(original).find((b) => b.type === "mdat") as { start: number; end: number };
    const data = mdat.start + 8;
    expect(boxes(bytes).find((b) => b.start === mdat.start)?.type, "still an mdat").toBe("mdat");
    expect(Buffer.from(bytes.subarray(0, data)).equals(Buffer.from(original.subarray(0, data))), "before the mdat").toBe(true);
    expect(Buffer.from(bytes.subarray(mdat.end)).equals(Buffer.from(original.subarray(mdat.end))), "after the mdat").toBe(true);
    const expected = new Uint8Array(mdat.end - data);
    for (const [start, end] of samples) expected.set(original.subarray(data + start, data + end), start);
    expect([...bytes.subarray(data, mdat.end)]).toEqual([...expected]);
    return text(bytes);
  };

  it.each([
    "mp4-codec-av01",
    "mp4-codec-vp09",
    "mp4-codec-mp4v",
    "mp4-codec-encv",
    "mp4-avc1-no-avcc",
    "mp4-avc1-no-sps",
    "mp4-hvc1-no-sps",
    "mp4-hev1-avcc",
    "mp4-nal-overrun",
    "mp4-tables-unlocatable",
    "mp4-amp-outside-mdat",
    "mp4-ftyp-payload",
    "mp4-styp-payload",
    "mp4-nonvide-codec",
    "mp4-tfhd-track-zero",
  ])("refuses %s, metadata tracks allowed or not", (name) => {
    expect(run(name)).toEqual({ ok: false, error: "file.malformed" });
    expect(run(name, { allowMetadataTracks: true })).toEqual({ ok: false, error: "file.malformed" });
  });

  it.each([
    "mp4-avcc-sps-bomb",
    "mp4-hvcc-sps-bomb",
    "mp4-avc3-inband-sps-bomb",
    "mp4-hev1-inband-sps-bomb",
    "mp4-fragmented-sps-bomb",
    "mp4-nonvide-sps-bomb",
  ])("reads the 16384 x 16384 SPS in %s, whatever tkhd and the sample entry say", (name) => {
    expect(run(name)).toEqual({ ok: false, error: "file.dimensionsTooLarge" });
    // The size is all that is wrong with it.
    expect(run(name, { skipDimensionLimits: true }).ok).toBe(true);
  });

  it("keeps an avc3 track carrying its 64 x 48 SPS in band, and a fragmented file whose mdats are all samples, byte for byte", () => {
    for (const name of ["mp4-avc3-inband-sps", "mp4-fragmented-avc"]) {
      const result = sanitized(name);
      expect(Buffer.from(result.bytes).equals(Buffer.from(input(name).input)), name).toBe(true);
      expect([result.width, result.height], name).toEqual([64, 48]);
    }
  });

  it("zeroes a ZIP inside the mdat after the last sample", () => {
    expect(keepsOnlySamples("mp4-mdat-zip-after-samples", [[0, 32]])).not.toContain("PK");
  });

  it("zeroes a dashcam's GPS records between the samples", () => {
    // Samples of 20 and 12 bytes, each followed by a 76-byte record.
    const out = keepsOnlySamples("mp4-mdat-freegps", [
      [0, 20],
      [96, 108],
    ]);
    expect(out).not.toContain("freeGPS");
    expect(out).not.toContain("5320.988");
  });

  it("zeroes what no trun sample covers in a fragment's mdat", () => {
    // Two 20-byte samples, located through tfhd's base_data_offset and the second trun's data_offset.
    const out = keepsOnlySamples("mp4-fragmented-freegps-zip", [
      [0, 20],
      [96, 116],
    ]);
    for (const gone of ["freeGPS", "5320.988", "PK"]) expect(out).not.toContain(gone);
  });

  it.each(["mp4-text-tx3g", "mp4-text-c608"])("zeroes %s's samples like GPS, and keeps them when metadata tracks are allowed", (name) => {
    expect(keepsOnlySamples(name, [[0, 32]])).not.toContain("+53.3498");
    const kept = run(name, { allowMetadataTracks: true });
    expect(kept.ok && text(kept.bytes)).toContain("+53.3498");
  });

  it("keeps an ftyp of 14 compatible brands", () => {
    const { bytes } = sanitized("mp4-ftyp-14-brands");
    expect(Buffer.from(bytes.subarray(0, 72)).equals(Buffer.from(input("mp4-ftyp-14-brands").input.subarray(0, 72)))).toBe(true);
  });

  it.each([
    ["mp4-prft", "prft"],
    ["mp4-unknown-in-moov", "zzzz"],
  ])("turns %s's %s box into a zeroed free box of the same size", (name, type) => {
    const original = input(name).input;
    const { bytes } = sanitized(name);
    const at = text(original).indexOf(type) - 4;
    const size = new DataView(original.buffer, original.byteOffset).getUint32(at);
    expect(bytes.length).toBe(original.length);
    expect(text(bytes.subarray(at, at + 8))).toBe(`${text(original.subarray(at, at + 4))}free`);
    expect(bytes.subarray(at + 8, at + size).every((v) => v === 0)).toBe(true);
    expect(text(bytes)).not.toContain(type);
    expect(text(bytes)).not.toContain("PK");
  });
});
