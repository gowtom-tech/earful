import { describe, expect, it } from "vitest";
import { attachmentProblem, kindOf, recordingMimeType } from "../src/attachments.js";

const MiB = 1024 * 1024;
const file = (type: string, size: number) => new File([new Uint8Array(size)], "f", { type });

describe("kindOf", () => {
  it.each([
    ["image/png", "image"],
    ["image/jpeg", "image"],
    ["video/webm;codecs=vp9", "video"],
    ["video/quicktime", "video"],
    ["image/svg+xml", null],
    ["application/pdf", null],
    ["", null],
  ])("%s is %s", (type, kind) => {
    expect(kindOf(file(type, 1))).toBe(kind);
  });
});

describe("attachmentProblem mirrors the server's rules and words", () => {
  it("accepts three pictures, or pictures and one video", () => {
    expect(attachmentProblem([file("image/png", 10), file("image/gif", 10), file("video/webm", 10)])).toBeNull();
  });

  it.each([
    [[file("image/png", 1), file("image/png", 1), file("image/png", 1), file("image/png", 1)], "Please attach at most 3 files."],
    [[file("image/png", 0)], "That file is empty."],
    [[file("image/svg+xml", 10)], "Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached."],
    [[file("image/png", 3 * MiB + 1)], "Pictures can be up to 3 MB."],
    [[file("video/mp4", 8 * MiB + 1)], "Videos can be up to 8 MB."],
    [[file("video/webm", 10), file("video/mp4", 10)], "Only one video per report."],
    [[file("video/mp4", 7 * MiB), file("image/png", 3 * MiB)], "Attachments can be up to 9.5 MB in total."],
  ])("refuses %#", (files, problem) => {
    expect(attachmentProblem(files)).toBe(problem);
  });
});

describe("recordingMimeType", () => {
  it("prefers VP9, then VP8, then plain WebM, then the browser's default", () => {
    expect(recordingMimeType(() => true)).toBe("video/webm;codecs=vp9");
    expect(recordingMimeType((t) => t !== "video/webm;codecs=vp9")).toBe("video/webm;codecs=vp8");
    expect(recordingMimeType((t) => t === "video/webm")).toBe("video/webm");
    expect(recordingMimeType(() => false)).toBe("");
  });
});
