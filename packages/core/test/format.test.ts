import { describe, expect, it } from "vitest";
import { notificationFields, renderText, toIdPrefix } from "../src/format.js";
import type { FeedbackNotification } from "../src/types.js";

const base: FeedbackNotification = {
  reportId: "3f2b8c1d-0000-4000-8000-000000000001",
  shortRef: "3f2b8c1d",
  title: "Acme feedback: bug",
  category: "bug",
  message: "It broke",
  page: "/checkout",
  replyPossible: true,
  reporterLabel: null,
  createdAt: new Date(0),
  files: [],
  filesNote: null,
};

describe("notification formatting", () => {
  it("lists page, reply marker and ref", () => {
    expect(notificationFields(base)).toEqual([
      ["Page", "/checkout"],
      ["Reply possible", "yes, email stored"],
      ["Ref", "3f2b8c1d"],
    ]);
  });

  it("adds the reporter and the files note when present", () => {
    const fields = notificationFields({ ...base, page: null, replyPossible: false, reporterLabel: "ada", filesNote: "1 picture" });
    expect(fields).toEqual([
      ["Page", "-"],
      ["Reporter", "ada"],
      ["Reply possible", "no email given"],
      ["Ref", "3f2b8c1d"],
      ["Attachments", "1 picture"],
    ]);
  });

  it("renders plain text", () => {
    expect(renderText(base)).toBe("Acme feedback: bug\n\nIt broke\n\nPage: /checkout\nReply possible: yes, email stored\nRef: 3f2b8c1d");
  });
});

describe("toIdPrefix", () => {
  it.each([
    ["3f2b8c1d", "3f2b8c1d"],
    ["3F2B8C1D4E", "3f2b8c1d-4e"],
    [" 3f2b8c1d-4e ", "3f2b8c1d-4e"],
    ["3f2b8c1d00004000800000000000000a", "3f2b8c1d-0000-4000-8000-00000000000a"],
    ["", null],
    ["xyz", null],
    ["3f2b8c1d00004000800000000000000a0", null],
  ])("%j becomes %j", (input, expected) => {
    expect(toIdPrefix(input)).toBe(expected);
  });
});
