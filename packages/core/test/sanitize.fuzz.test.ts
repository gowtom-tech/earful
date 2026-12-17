/**
 * Mutation fuzzing of the structural sanitizer, seeded from the crafted corpus, its sanitized
 * outputs and valid samples. Fixed seed and a time box in CI; see CONTRIBUTING.md ("Fuzzing") for a
 * long local run. Inputs that once broke a property are kept as corpus cases ("fuzz-*").
 */

import { closeSync, openSync, writeSync } from "node:fs";
import { corpus, type Kind } from "@earful-dev/test-support/corpus";
import { checkSanitizer, fc, fuzzBudget, mutate, mutation, toBase64 } from "@earful-dev/test-support/fuzz";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/rules.js";
import { sanitizeStructure } from "../src/sanitize.js";
import { sampleFile } from "../src/testing.js";

const KINDS: Kind[] = ["png", "jpeg", "gif", "webp", "mp4", "webm"];

function seedsOf(kind: Kind): Uint8Array[] {
  const seeds: Uint8Array[] = [sampleFile(kind), sampleFile(kind, 600)];
  for (const c of corpus()) {
    if (c.kind !== kind) continue;
    seeds.push(c.input);
    const out = sanitizeStructure(kind, c.input, DEFAULT_LIMITS, { skipDimensionLimits: true });
    if (out.ok) seeds.push(out.bytes);
  }
  return seeds;
}

describe("sanitizer fuzzing", () => {
  it("every seed satisfies the properties unmutated", () => {
    for (const kind of KINDS) for (const seed of seedsOf(kind)) checkSanitizer(seed);
  });

  for (const kind of KINDS) {
    const seeds = seedsOf(kind);
    it.each([false, true])(
      `${kind}: mutated files never break a property (skipDimensionLimits %s)`,
      (skip) => {
        fc.assert(
          fc.property(fc.nat({ max: seeds.length - 1 }), fc.array(mutation, { minLength: 1, maxLength: 5 }), (index, mutations) => {
            const input = mutate(kind, seeds[index] as Uint8Array, mutations);
            try {
              checkSanitizer(input, DEFAULT_LIMITS, skip);
            } catch (error) {
              throw new Error(`${String(error)}\n  input (base64): ${toBase64(input)}`);
            }
          }),
          {
            seed: fuzzBudget.seed + KINDS.indexOf(kind) + (skip ? 100 : 0),
            numRuns: fuzzBudget.runs,
            interruptAfterTimeLimit: fuzzBudget.timeLimit,
            markInterruptAsFailure: false,
          },
        );
      },
      120_000,
    );
  }

  it("huge declared sizes allocate nothing large", () => {
    // Every length field, one at a time, set to the largest values a field can hold.
    for (const kind of KINDS) {
      for (const seed of seedsOf(kind).slice(0, 6)) {
        for (let at = 0; at + 4 <= Math.min(seed.length, 400); at++) {
          for (const value of [0xffffffff, 0x7fffffff, 0x80000000]) {
            for (const little of [false, true]) {
              checkSanitizer(mutate(kind, seed, [{ op: "write32", at, value, little }]));
            }
          }
        }
      }
    }
    expect(true).toBe(true);
  }, 120_000);

  it("records cases for the .NET differential check when EARFUL_FUZZ_DIFF is set", () => {
    // EARFUL_FUZZ_DIFF=<file>: one JSON line per mutated input with the TypeScript result. The .NET
    // fuzz tests read the same variable and must produce exactly the same (CONTRIBUTING.md).
    const file = process.env.EARFUL_FUZZ_DIFF;
    // Written line by line: nested inputs reach hundreds of kilobytes each.
    const fd = file ? openSync(file, "w") : null;
    let lines = 0;
    const count = file ? fuzzBudget.runs : 50;
    for (const kind of KINDS) {
      const seeds = seedsOf(kind);
      const samples = fc.sample(fc.tuple(fc.nat({ max: seeds.length - 1 }), fc.array(mutation, { minLength: 1, maxLength: 5 })), {
        numRuns: count,
        seed: fuzzBudget.seed + 1000 + KINDS.indexOf(kind),
      });
      for (const [index, mutations] of samples) {
        const input = mutate(kind, seeds[index] as Uint8Array, mutations);
        const result = sanitizeStructure(kind, input, DEFAULT_LIMITS);
        const record = {
          kind,
          input: toBase64(input),
          output: result.ok ? toBase64(result.bytes) : null,
          error: result.ok ? null : result.error,
        };
        if (fd !== null) writeSync(fd, `${JSON.stringify(record)}\n`);
        lines++;
      }
    }
    if (fd !== null) closeSync(fd);
    expect(lines).toBe(count * KINDS.length);
  }, 600_000);
});
