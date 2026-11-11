/**
 * The duplication ratchet (scripts/check-duplication.mjs): a new clone inside one bounded context
 * fails, a clone across contexts never does, and fewer clones may shrink the baseline.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error because: a plain .mjs script without type declarations
import { compare, contextOf, countByPair, findClones, updatedBaseline } from "../check-duplication.mjs";

const A = "packages/core/src/a.ts";
const B = "packages/core/src/b.ts";
const clone = (a: string, b: string, where = `${a} <-> ${b}`) => ({ pair: [a, b].sort().join(" <-> "), lines: 10, where });
const pair = `${A} <-> ${B}`;

describe("duplication ratchet", () => {
  it("names the bounded context of a file", () => {
    expect(contextOf("packages/core/src/service.ts")).toBe("packages/core");
    expect(contextOf("dotnet/src/Earful.S3/S3FileStore.cs")).toBe("dotnet/src/Earful.S3");
    expect(contextOf("java/earful-core/src/main/java/dev/earful/X.java")).toBe("java/earful-core");
    expect(contextOf("scripts/check.mjs")).toBe("scripts");
  });

  it("passes clones the baseline already counts", () => {
    const { added, shrinkable } = compare([clone(A, B)], { [pair]: { count: 1, because: "x" } });
    expect(added).toEqual([]);
    expect(shrinkable).toEqual([]);
  });

  it("fails a new clone inside one context, and one more in a known pair", () => {
    expect(compare([clone(A, B)], {}).added).toHaveLength(1);
    expect(compare([clone(A, B, "1"), clone(A, B, "2")], { [pair]: { count: 1, because: "x" } }).added).toHaveLength(2);
  });

  it("never fails a clone across contexts, and reports it", () => {
    const across = clone("packages/mongodb/src/index.ts", "packages/postgres/src/index.ts");
    const result = compare([across], {});
    expect(result.added).toEqual([]);
    expect(result.across).toEqual([across]);
  });

  it("says which pairs can shrink, and an update lowers them and keeps the reason", () => {
    const baseline = { [pair]: { count: 2, because: "x" } };
    expect(compare([clone(A, B)], baseline).shrinkable).toEqual([pair]);
    expect(updatedBaseline(baseline, { [pair]: 1 }, undefined)).toEqual({ [pair]: { count: 1, because: "x" } });
    expect(updatedBaseline(baseline, {}, undefined)).toEqual({});
  });

  it("grows the baseline only with a reason", () => {
    expect(updatedBaseline({}, { [pair]: 1 }, undefined)).toEqual({});
    expect(updatedBaseline({}, { [pair]: 1 }, "kept apart because ...")).toEqual({
      [pair]: { count: 1, because: "kept apart because ..." },
    });
  });

  it("counts clones per file pair", () => {
    expect(countByPair([clone(A, B), clone(A, B)])).toEqual({ [pair]: 2 });
  });

  it("finds nothing in this repository that the committed baseline does not list", () => {
    const baseline = JSON.parse(readFileSync(new URL("../../quality/duplication-baseline.json", import.meta.url), "utf8")).pairs;
    expect(compare(findClones(), baseline).added).toEqual([]);
  });
});
