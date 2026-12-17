/**
 * Mutation fuzzing seeded from real pictures made by libvips (EXIF, orientation, animation), first
 * through the structural sanitizer, then, for what it accepts, through the re-encoder: a damaged
 * picture must come out as the same kind of picture or be refused, never crash or hang the server.
 */
import { DEFAULT_LIMITS, type FileKind, sanitizeStructure, sniffFile } from "@earful-dev/core";
import { checkSanitizer, fc, fuzzBudget, mutate, mutation, toBase64 } from "@earful-dev/test-support/fuzz";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { SharpReencoder } from "../src/index.js";

const W = 24;
const H = 16;
const rgba = (shift: number) => {
  const data = Buffer.alloc(W * H * 4);
  for (let i = 0; i < W * H; i++) data.set([(i * 7 + shift) % 256, (i * 3) % 256, 128, 255], i * 4);
  return data;
};
const still = () => sharp(rgba(0), { raw: { width: W, height: H, channels: 4 } });
const animated = () => sharp(Buffer.concat([rgba(0), rgba(90)]), { raw: { width: W, height: H * 2, channels: 4, pageHeight: H } });
const exif = { IFD0: { Make: "Phone" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "53/1 20/1 5928/100" } };
/** The widget test's picture (e2e/widget.spec.ts). */
const E2E_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mP4z8BAEmIY1TCqYfhqAACQ+f8B8u7oVwAAAABJRU5ErkJggg==",
  "base64",
);

const seeds: Uint8Array[] = [];
beforeAll(async () => {
  const files = await Promise.all([
    still().png().toBuffer(),
    still().jpeg().withExif(exif).toBuffer(),
    still().jpeg().withMetadata({ orientation: 6 }).toBuffer(),
    still().webp().withExif(exif).toBuffer(),
    still().webp({ lossless: true }).toBuffer(),
    animated().gif({ loop: 0 }).toBuffer(),
    animated().webp({ loop: 0 }).withExif(exif).toBuffer(),
  ]);
  seeds.push(...files.map((b) => new Uint8Array(b)), new Uint8Array(E2E_PNG));
});

const reencoder = new SharpReencoder();

describe("fuzzing real pictures", () => {
  it("structural sanitizer: never breaks a property", () => {
    fc.assert(
      fc.property(fc.nat({ max: 1000 }), fc.array(mutation, { minLength: 1, maxLength: 5 }), (n, mutations) => {
        const seed = seeds[n % seeds.length] as Uint8Array;
        const input = mutate(sniffFile(seed) as FileKind, seed, mutations);
        try {
          checkSanitizer(input);
        } catch (error) {
          throw new Error(`${String(error)}\n  input (base64): ${toBase64(input)}`);
        }
      }),
      { seed: fuzzBudget.seed, numRuns: fuzzBudget.runs, interruptAfterTimeLimit: fuzzBudget.timeLimit, markInterruptAsFailure: false },
    );
  }, 120_000);

  it("re-encoder: what the sanitizer accepts comes out as the same kind or is refused", async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: 1000 }), fc.array(mutation, { minLength: 1, maxLength: 3 }), async (n, mutations) => {
        const seed = seeds[n % seeds.length] as Uint8Array;
        const kind = sniffFile(seed) as FileKind;
        const input = mutate(kind, seed, mutations);
        const actual = sniffFile(input);
        if (!actual) return;
        const structure = sanitizeStructure(actual, input, DEFAULT_LIMITS);
        if (!structure.ok) return;
        const file = { index: 0, kind: actual, contentType: `image/${actual}`, extension: actual, bytes: structure.bytes };
        let out: Awaited<ReturnType<SharpReencoder["sanitize"]>> | null = null;
        try {
          out = await reencoder.sanitize(file, { limits: DEFAULT_LIMITS });
        } catch {
          return; // refused: Earful withholds the file
        }
        if (sniffFile(out.bytes) !== actual) throw new Error(`re-encoded ${actual} sniffs as ${sniffFile(out.bytes)}: ${toBase64(input)}`);
      }),
      {
        seed: fuzzBudget.seed,
        numRuns: Math.min(fuzzBudget.runs, 300),
        interruptAfterTimeLimit: fuzzBudget.timeLimit,
        markInterruptAsFailure: false,
      },
    );
    expect(seeds.length).toBe(8);
  }, 120_000);
});
