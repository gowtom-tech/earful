import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, DEFAULT_MESSAGES, formatMB, formatMessage } from "../src/rules.js";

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

  it("leaves unknown placeholders alone", () => {
    expect(formatMessage("{nope} and {maxFiles}", DEFAULT_LIMITS)).toBe("{nope} and 3");
  });
});
