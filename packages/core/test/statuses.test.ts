import { describe, expect, it } from "vitest";
import { FEEDBACK_STATUSES, isOpenStatus } from "../src/index.js";

describe("statuses", () => {
  it("lists every status, in workflow order", () => {
    expect(FEEDBACK_STATUSES).toEqual(["new", "in_progress", "addressed", "declined", "dismissed"]);
  });

  it("calls new and in_progress open: they have no resolution time", () => {
    expect(FEEDBACK_STATUSES.filter(isOpenStatus)).toEqual(["new", "in_progress"]);
  });
});
