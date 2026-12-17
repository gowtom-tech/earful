/**
 * The structural sanitizer's golden files. contract/sanitize/cases holds, for every case of the
 * crafted corpus, its input and the exact bytes every implementation must produce (or the error
 * it must give); the .NET tests read the same files. Regenerate after an intended change with
 *
 *   EARFUL_UPDATE_GOLDEN=1 pnpm vitest run contract/test/sanitize-golden.test.ts
 *
 * and read the diff of cases.json and the changed files before committing them.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DEFAULT_LIMITS, type FileKind, sanitizeStructure, sniffFile } from "@earful-dev/core";
import { corpus } from "@earful-dev/test-support/corpus";
import { describe, expect, it } from "vitest";

const dir = new URL("../sanitize/cases/", import.meta.url);
const manifestUrl = new URL("../sanitize/cases.json", import.meta.url);
const update = process.env.EARFUL_UPDATE_GOLDEN === "1";
const cases = corpus();

interface ManifestEntry {
  name: string;
  kind: FileKind;
  expect: string;
  skipDimensionLimits: boolean;
  allowMetadataTracks: boolean;
  note: string;
}

const run = (kind: FileKind, input: Uint8Array, c: { skipDimensionLimits?: boolean; allowMetadataTracks?: boolean }) =>
  sanitizeStructure(kind, input, DEFAULT_LIMITS, {
    skipDimensionLimits: c.skipDimensionLimits ?? false,
    allowMetadataTracks: c.allowMetadataTracks ?? false,
  });

if (update) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const manifest: ManifestEntry[] = [];
  for (const c of cases) {
    const result = run(c.kind, c.input, c);
    writeFileSync(new URL(`${c.name}.input`, dir), c.input);
    if (result.ok) writeFileSync(new URL(`${c.name}.output`, dir), result.bytes);
    manifest.push({
      name: c.name,
      kind: c.kind,
      expect: c.expect,
      skipDimensionLimits: c.skipDimensionLimits ?? false,
      allowMetadataTracks: c.allowMetadataTracks ?? false,
      note: c.note,
    });
  }
  writeFileSync(manifestUrl, `${JSON.stringify(manifest, null, 2)}\n`);
}

const manifest: ManifestEntry[] = existsSync(manifestUrl) ? JSON.parse(readFileSync(manifestUrl, "utf8")) : [];

describe("sanitizer golden files", () => {
  it("cases.json lists exactly the corpus", () => {
    expect(manifest.map((m) => m.name)).toEqual(cases.map((c) => c.name));
    expect(manifest.map(({ name, kind, expect }) => ({ name, kind, expect }))).toEqual(
      cases.map(({ name, kind, expect }) => ({ name, kind, expect })),
    );
  });

  it("holds no stray files", () => {
    const expected = cases.flatMap((c) => (c.expect === "ok" ? [`${c.name}.input`, `${c.name}.output`] : [`${c.name}.input`])).sort();
    expect(readdirSync(dir).sort()).toEqual(expected);
  });

  for (const c of cases) {
    it(`${c.name}: ${c.note}`, () => {
      expect(sniffFile(c.input), "the corpus file sniffs as its kind").toBe(c.kind);
      expect(Buffer.from(readFileSync(new URL(`${c.name}.input`, dir))).equals(Buffer.from(c.input)), "checked-in input is current").toBe(
        true,
      );
      const result = run(c.kind, c.input, c);
      if (c.expect === "ok") {
        expect(result.ok ? "ok" : result.error).toBe("ok");
        if (!result.ok) return;
        const golden = readFileSync(new URL(`${c.name}.output`, dir));
        expect(Buffer.from(result.bytes).equals(golden), "output equals the golden file").toBe(true);
        // Sanitizing is idempotent: a sanitized file passes through unchanged.
        const again = run(c.kind, result.bytes, c);
        expect(again.ok && Buffer.from(again.bytes).equals(golden), "sanitizing twice changes nothing").toBe(true);
      } else {
        expect(result.ok ? "ok" : result.error).toBe(c.expect);
      }
    });
  }
});
