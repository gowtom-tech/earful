import { createFeedbackService, DEFAULT_LIMITS, type FileKind, inlineDispatcher, sanitizeStructure, sniffFile } from "@earful-dev/core";
import { MemoryFeedbackStore, MemoryFileStore, RecordingNotifier, silentLogger } from "@earful-dev/core/testing";
import { ZIP } from "@earful-dev/test-support/corpus";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { SharpReencoder } from "../src/index.js";

const W = 48;
const H = 32;

/** A colourful RGBA test picture, so a broken decode or a rotation shows up in the pixels. */
function pixels(width = W, height = H, shift = 0) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x * 5 + shift) % 256;
      data[i + 1] = (y * 7) % 256;
      data[i + 2] = x < width / 2 ? 200 : 40;
      data[i + 3] = 255;
    }
  }
  return data;
}
const raw = (width = W, height = H) => sharp(pixels(width, height), { raw: { width, height, channels: 4 } });

/** EXIF with a GPS position, the way phones write it. */
const gpsExif = {
  IFD0: { Make: "Phone", Model: "Pocket 9", Copyright: "Jane Visitor" },
  IFD3: { GPSLatitudeRef: "N", GPSLatitude: "53/1 20/1 5928/100", GPSLongitudeRef: "W", GPSLongitude: "6/1 15/1 3708/100" },
};

/** Real files, made by libvips itself. */
const real = {
  png: () => raw().png().toBuffer(),
  jpeg: () => raw().jpeg({ quality: 92 }).withExif(gpsExif).toBuffer(),
  jpegRotated: () => raw().jpeg({ quality: 92 }).withMetadata({ orientation: 6 }).withExif(gpsExif).toBuffer(),
  webp: () => raw().webp({ quality: 90 }).withExif(gpsExif).toBuffer(),
  webpLossless: () => raw().webp({ lossless: true }).withExif(gpsExif).toBuffer(),
  gif: () => {
    const frames = Buffer.concat([pixels(W, H, 0), pixels(W, H, 80), pixels(W, H, 160)]);
    return sharp(frames, { raw: { width: W, height: H * 3, channels: 4, pageHeight: H } })
      .gif({ loop: 0, delay: [100, 100, 100] })
      .toBuffer();
  },
  animatedWebp: () => {
    const frames = Buffer.concat([pixels(W, H, 0), pixels(W, H, 120)]);
    return sharp(frames, { raw: { width: W, height: H * 2, channels: 4, pageHeight: H } })
      .webp({ quality: 90, loop: 0, delay: [100, 100] })
      .withExif(gpsExif)
      .toBuffer();
  },
};

const u8 = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
const decode = (bytes: Uint8Array, animated = false) =>
  sharp(bytes, { animated }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
/** Mean absolute difference per channel, 0-255. */
const difference = (a: Buffer, b: Buffer) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] as number) - (b[i] as number));
  return sum / a.length;
};
const structural = (kind: FileKind, bytes: Uint8Array) => {
  const result = sanitizeStructure(kind, bytes, DEFAULT_LIMITS);
  if (!result.ok) throw new Error(`refused: ${result.error}`);
  return result.bytes;
};
const file = (bytes: Uint8Array) => {
  const kind = sniffFile(bytes);
  if (!kind) throw new Error("not a picture");
  return { index: 0, kind, contentType: `image/${kind}`, extension: kind, bytes };
};
const reencoder = new SharpReencoder();
const context = { limits: DEFAULT_LIMITS };

describe("the structural sanitizer on real files", () => {
  it.each(Object.keys(real) as (keyof typeof real)[])("%s still decodes to exactly the same pixels", async (name) => {
    const original = u8(await real[name]());
    const kind = sniffFile(original) as FileKind;
    const cleaned = structural(kind, original);
    const animated = name === "gif" || name === "animatedWebp";
    const before = await decode(original, animated);
    const after = await decode(cleaned, animated);
    expect(after.info).toMatchObject({ width: before.info.width, height: before.info.height });
    expect(after.data.equals(before.data)).toBe(true);
  });

  it.each(["jpeg", "webp", "webpLossless", "animatedWebp"] as const)("%s loses its EXIF and GPS", async (name) => {
    const original = u8(await real[name]());
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const cleaned = structural(sniffFile(original) as FileKind, original);
    expect((await sharp(cleaned).metadata()).exif).toBeUndefined();
    expect(Buffer.from(cleaned).toString("latin1")).not.toContain("Pocket 9");
  });

  it("keeps a phone photo's orientation and nothing else", async () => {
    const cleaned = structural("jpeg", u8(await real.jpegRotated()));
    const meta = await sharp(cleaned).metadata();
    expect(meta.orientation).toBe(6);
    expect(Buffer.from(cleaned).toString("latin1")).not.toContain("Pocket 9");
  });

  it("cuts a ZIP appended to a real PNG and a video appended to a real JPEG", async () => {
    const png = u8(await real.png());
    const pngPolyglot = Buffer.concat([png, ZIP]);
    expect(Buffer.from(structural("png", u8(pngPolyglot))).equals(Buffer.from(png))).toBe(true);
    const jpeg = u8(await real.jpeg());
    const motion = u8(Buffer.concat([jpeg, Buffer.from("\0\0\0\x18ftypmp42\0\0\0\0mp42isom\0\0\0\x08mdat", "latin1")]));
    const cleaned = structural("jpeg", motion);
    expect(Buffer.from(cleaned).toString("latin1")).not.toContain("ftyp");
    expect((await decode(cleaned)).data.equals((await decode(jpeg)).data)).toBe(true);
  });
});

describe("SharpReencoder", () => {
  it.each([
    ["png", 0],
    ["jpeg", 6],
    ["webp", 6],
    ["webpLossless", 0],
  ] as const)("re-encodes %s in its own format with the same picture and no metadata", async (name, tolerance) => {
    const original = structural(sniffFile(u8(await real[name]())) as FileKind, u8(await real[name]()));
    const out = await reencoder.sanitize(file(original), context);
    expect(sniffFile(out.bytes)).toBe(sniffFile(original));
    const meta = await sharp(out.bytes).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    const [before, after] = [await decode(original), await decode(out.bytes)];
    expect([after.info.width, after.info.height]).toEqual([W, H]);
    expect(difference(before.data, after.data)).toBeLessThanOrEqual(tolerance);
  });

  it("re-encodes a PNG compressed, not as raw pixels", async () => {
    // A screenshot is mostly flat colour: compressed it is tiny, raw it is width x height x 4.
    const screenshot = await sharp({ create: { width: 1920, height: 1080, channels: 4, background: "#f0f0f5" } })
      .composite([{ input: { create: { width: 500, height: 200, channels: 4, background: "#1e5ac8" } }, left: 100, top: 100 }])
      .png()
      .toBuffer();
    const out = await reencoder.sanitize(file(structural("png", u8(screenshot))), context);
    expect(sniffFile(out.bytes)).toBe("png");
    expect(out.bytes.length).toBeLessThan(200_000);
  });

  it("applies the JPEG orientation to the pixels", async () => {
    const out = await reencoder.sanitize(file(structural("jpeg", u8(await real.jpegRotated()))), context);
    const meta = await sharp(out.bytes).metadata();
    expect([meta.width, meta.height, meta.orientation]).toEqual([H, W, undefined]);
  });

  it.each([
    ["gif", 3],
    ["animatedWebp", 2],
  ] as const)("keeps %s animated", async (name, pages) => {
    const original = structural(sniffFile(u8(await real[name]())) as FileKind, u8(await real[name]()));
    const out = await reencoder.sanitize(file(original), context);
    expect(sniffFile(out.bytes)).toBe(sniffFile(original));
    expect((await sharp(out.bytes).metadata()).pages).toBe(pages);
  });

  it("refuses to decode more pixels than the limit", async () => {
    const big = structural("png", u8(await raw(400, 300).png().toBuffer()));
    await expect(reencoder.sanitize(file(big), { limits: { ...DEFAULT_LIMITS, maxPixels: 100_000 } })).rejects.toThrow(/pixel limit/i);
  });

  it("throws on pixel data that does not decode", async () => {
    const png = Buffer.from(structural("png", u8(await real.png())));
    const idat = png.indexOf("IDAT");
    png.fill(0x41, idat + 4, idat + 40); // corrupt the zlib stream, keep the chunk structure
    await expect(reencoder.sanitize(file(u8(png)), context)).rejects.toThrow();
  });

  it("passes videos through", async () => {
    const video = { index: 0, kind: "mp4" as const, contentType: "video/mp4", extension: "mp4", bytes: new Uint8Array([1, 2, 3]) };
    expect(await reencoder.sanitize(video, context)).toBe(video);
  });

  it("plugs into the service: stored files are re-encoded, broken ones withheld", async () => {
    const files = new MemoryFileStore();
    const notifier = new RecordingNotifier();
    const service = createFeedbackService({
      store: new MemoryFeedbackStore(),
      files,
      notifiers: [notifier],
      dispatcher: inlineDispatcher,
      logger: silentLogger,
      attachments: { sanitizers: [reencoder] },
    });
    const broken = Buffer.from(u8(await real.png()));
    broken.fill(0x41, broken.indexOf("IDAT") + 4, broken.indexOf("IDAT") + 40);
    const result = await service.submit({ message: "x", files: [u8(await real.jpeg()), u8(broken)] });
    expect(result.ok).toBe(true);
    expect(files.files.size).toBe(1);
    const [stored] = [...files.files.values()];
    expect((await sharp(stored?.bytes).metadata()).exif).toBeUndefined();
    expect(notifier.notifications[0]?.filesNote).toBe("1 picture; 1 file withheld (could not be sanitized)");
  });
});
