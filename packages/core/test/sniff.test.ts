import { describe, expect, it } from "vitest";
import { sniffFile } from "../src/sniff.js";
import { sampleFile } from "../src/testing.js";

const ascii = (s: string) => [...new TextEncoder().encode(s)];
const bytes = (...parts: (number[] | string)[]) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? ascii(p) : p)));
const ftyp = (brand: string) => bytes([0, 0, 0, 0x18], "ftyp", brand, [0, 0, 0, 0]);

describe("sniffFile", () => {
  it.each(["png", "jpeg", "gif", "webp", "webm", "mp4"] as const)("recognises %s", (kind) => {
    expect(sniffFile(sampleFile(kind))).toBe(kind);
  });

  it("accepts GIF87a too", () => {
    expect(sniffFile(bytes("GIF87a", [0, 0]))).toBe("gif");
  });

  it.each(["isom", "mp42", "qt  ", "M4V ", "avc1", "3gp5"])("treats ISO brand %j as video", (brand) => {
    expect(sniffFile(ftyp(brand))).toBe("mp4");
  });

  it.each(["heic", "avif", "M4A ", "mif1"])("refuses ISO brand %j (pictures and audio)", (brand) => {
    expect(sniffFile(ftyp(brand))).toBeNull();
  });

  it("refuses plain Matroska", () => {
    expect(sniffFile(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88], "matroska"))).toBeNull();
  });

  it("refuses RIFF that is not WebP (e.g. WAV)", () => {
    expect(sniffFile(bytes("RIFF", [0, 0, 0, 0], "WAVEfmt "))).toBeNull();
  });

  it.each([
    ["text", bytes("hello, world")],
    ["SVG", bytes("<svg xmlns='http://www.w3.org/2000/svg'/>")],
    ["PDF", bytes("%PDF-1.7")],
    ["empty", new Uint8Array()],
    ["truncated PNG", bytes([0x89, 0x50, 0x4e])],
  ])("refuses %s", (_name, content) => {
    expect(sniffFile(content)).toBeNull();
  });
});
