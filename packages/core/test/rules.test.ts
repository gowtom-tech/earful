import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, DEFAULT_MESSAGES, formatMB, formatMessage } from "../src/rules.js";
import { stripControls, trimSpace } from "../src/text.js";

const contract = (name: string) => {
  const json = JSON.parse(readFileSync(new URL(`../../../contract/${name}`, import.meta.url), "utf8"));
  delete json.$comment;
  return json;
};

describe("contract defaults", () => {
  it("limits equal contract/limits.json", () => {
    expect({ ...DEFAULT_LIMITS, categories: [...DEFAULT_LIMITS.categories] }).toEqual(contract("limits.json"));
  });

  it("messages equal contract/messages.json", () => {
    expect({ ...DEFAULT_MESSAGES }).toEqual(contract("messages.json"));
  });
});

describe("formatMB", () => {
  it.each([
    [3 * 1024 * 1024, "3"],
    [9.5 * 1024 * 1024, "9.5"],
    [8 * 1024 * 1024, "8"],
    [1_500_000, "1.4"],
  ])("%d bytes is %s", (bytes, expected) => {
    expect(formatMB(bytes)).toBe(expected);
  });
});

describe("formatMessage", () => {
  it("fills placeholders from the limits in force", () => {
    expect(formatMessage(DEFAULT_MESSAGES["file.imageTooLarge"], DEFAULT_LIMITS)).toBe("Pictures can be up to 3 MB.");
    expect(formatMessage(DEFAULT_MESSAGES["files.totalTooLarge"], { ...DEFAULT_LIMITS, maxTotalFileBytes: 5 * 1024 * 1024 })).toBe(
      "Attachments can be up to 5 MB in total.",
    );
  });

  it("fills the picture-size placeholders", () => {
    expect(formatMessage(DEFAULT_MESSAGES["file.dimensionsTooLarge"], DEFAULT_LIMITS)).toBe(
      "Pictures and videos can be up to 10000 pixels on a side and 40 megapixels.",
    );
    expect(formatMessage(DEFAULT_MESSAGES["file.dimensionsTooLarge"], { ...DEFAULT_LIMITS, maxPixels: 12_500_000 })).toContain(
      "12.5 megapixels",
    );
    expect(formatMessage(DEFAULT_MESSAGES["file.tooManyFrames"], DEFAULT_LIMITS)).toBe("Animations can have up to 1000 frames.");
  });

  it("leaves unknown placeholders alone", () => {
    expect(formatMessage("{nope} and {maxFiles}", DEFAULT_LIMITS)).toBe("{nope} and 3");
  });
});

describe("visitor text rules", () => {
  it("trims the contract's whitespace set, not JavaScript's", () => {
    expect(trimSpace("\u0085﻿  x 　 ")).toBe("x");
    expect(trimSpace("​x​")).toBe("​x​"); // zero-width space is not whitespace
    expect(trimSpace("᠎x")).toBe("᠎x"); // nor the Mongolian vowel separator
  });

  it("removes control characters but keeps tab, newline and carriage return", () => {
    expect(stripControls("a\u0000b\u001bc\u007fd\u0085e\u009ff\tg\nh\ri")).toBe("abcdef\tg\nh\ri");
  });
});
