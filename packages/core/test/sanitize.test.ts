import { corpus, ZIP } from "@earful/test-support/corpus";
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
    for (const size of [SAMPLE_MIN_SIZE[kind], 64, 256, 1000, 70_000]) {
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
