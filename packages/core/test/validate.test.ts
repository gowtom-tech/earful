import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/rules.js";
import { sampleFile } from "../src/testing.js";
import { normaliseCategory, normalisePage, validateFiles, validateSubmission } from "../src/validate.js";

const MiB = 1024 * 1024;

describe("validateSubmission: text", () => {
  it("accepts a minimal report and normalises it", () => {
    const result = validateSubmission({ message: "  It broke  " });
    expect(result).toEqual({
      ok: true,
      value: { category: "other", message: "It broke", contactEmail: null, page: null, files: [] },
    });
  });

  it.each([undefined, "", "   ", 42])("requires a message (%j)", (message) => {
    expect(validateSubmission({ message })).toEqual({ ok: false, errors: { message: ["Please tell us what happened."] } });
  });

  it("caps the message after trimming", () => {
    expect(validateSubmission({ message: ` ${"a".repeat(2000)} ` }).ok).toBe(true);
    expect(validateSubmission({ message: "a".repeat(2001) })).toEqual({
      ok: false,
      errors: { message: ["Please keep it under 2000 characters."] },
    });
  });

  it.each(["a@b.co", "first.last+tag@sub.example.ie", "  spaced@example.com  ", `${"a".repeat(314)}@b.com`])(
    "accepts the address %j",
    (contactEmail) => {
      const result = validateSubmission({ message: "x", contactEmail });
      expect(result.ok && result.value.contactEmail).toBe(contactEmail.trim());
    },
  );

  it.each(["nope", "a@b", "a b@c.de", "<a@b.co>", "a@b.co, c@d.ef", "a@@b.co", "@b.co", `${"a".repeat(315)}@b.com`])(
    "refuses the address %j",
    (contactEmail) => {
      expect(validateSubmission({ message: "x", contactEmail })).toEqual({
        ok: false,
        errors: { contactEmail: ["That doesn't look like an email address."] },
      });
    },
  );

  it("treats a blank email as none", () => {
    const result = validateSubmission({ message: "x", contactEmail: "   " });
    expect(result.ok && result.value.contactEmail).toBeNull();
  });

  it("reports text and file errors together", () => {
    const result = validateSubmission({ message: "", contactEmail: "bad", files: [new Uint8Array([1, 2, 3])] });
    expect(result.ok).toBe(false);
    expect(!result.ok && Object.keys(result.errors).sort()).toEqual(["contactEmail", "files[0]", "message"]);
  });

  it("uses replaced messages and custom limits", () => {
    const result = validateSubmission(
      { message: "abcdef" },
      { limits: { maxMessageLength: 5 }, messages: { "message.tooLong": "Max {maxMessageLength}, bitte." } },
    );
    expect(result).toEqual({ ok: false, errors: { message: ["Max 5, bitte."] } });
  });
});

describe("normaliseCategory", () => {
  it.each([
    ["bug", "bug"],
    [" IDEA ", "idea"],
    ["Other", "other"],
    ["praise", "other"],
    [undefined, "other"],
    [7, "other"],
  ])("%j becomes %j", (input, expected) => {
    expect(normaliseCategory(input)).toBe(expected);
  });

  it("falls back to the last configured category", () => {
    expect(normaliseCategory("bug", ["question", "complaint"])).toBe("complaint");
  });
});

describe("normalisePage", () => {
  it.each([
    ["/pricing", "/pricing"],
    ["/search?q=secret#top", "/search"],
    ["  /a/b  ", "/a/b"],
    ["https://evil.example/x", null],
    ["//evil.example/x", null],
    ["pricing", null],
    ["/ok\u0007", null],
    ["/ok\u202e", null],
    ["?only-query", null],
    ["", null],
    [undefined, null],
  ])("%j becomes %j", (input, expected) => {
    expect(normalisePage(input)).toBe(expected);
  });

  it("cuts long paths instead of refusing them, keeping exact-limit paths and surrogate pairs intact", () => {
    const exact = `/${"x".repeat(DEFAULT_LIMITS.maxPageLength - 1)}`;
    expect(normalisePage(exact)).toBe(exact);
    expect(normalisePage(`/${"x".repeat(300)}`)).toHaveLength(DEFAULT_LIMITS.maxPageLength);
    // An emoji (surrogate pair) straddling maxPageLength must drop the lone high surrogate.
    const emojiEdge = `/${"a".repeat(DEFAULT_LIMITS.maxPageLength - 2)}😀/more`;
    const cut = normalisePage(emojiEdge)!;
    expect(cut).toHaveLength(DEFAULT_LIMITS.maxPageLength - 1);
    expect(cut.charCodeAt(cut.length - 1)).toBe("a".charCodeAt(0));
  });
});

describe("validateFiles", () => {
  it("accepts up to three pictures and one video, typed by their bytes", () => {
    const { accepted, errors } = validateFiles([sampleFile("png"), sampleFile("jpeg"), sampleFile("webm")]);
    expect(errors).toEqual({});
    expect(accepted.map((f) => [f.index, f.contentType, f.extension])).toEqual([
      [0, "image/png", "png"],
      [1, "image/jpeg", "jpg"],
      [2, "video/webm", "webm"],
    ]);
  });

  it("refuses a fourth file as a set error", () => {
    const four = [sampleFile("png"), sampleFile("png"), sampleFile("png"), sampleFile("png")];
    expect(validateFiles(four)).toEqual({ accepted: [], errors: { files: ["Please attach at most 3 files."] } });
  });

  it("keys each refused file by its position and refuses them all", () => {
    const result = validateFiles([sampleFile("png"), new TextEncoder().encode("<svg/>"), new Uint8Array()]);
    expect(result).toEqual({
      accepted: [],
      errors: {
        "files[1]": ["Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached."],
        "files[2]": ["That file is empty."],
      },
    });
  });

  it("enforces the per-kind sizes", () => {
    expect(validateFiles([sampleFile("png", 3 * MiB)]).errors).toEqual({});
    expect(validateFiles([sampleFile("png", 3 * MiB + 1)]).errors).toEqual({ "files[0]": ["Pictures can be up to 3 MB."] });
    expect(validateFiles([sampleFile("mp4", 8 * MiB)]).errors).toEqual({});
    expect(validateFiles([sampleFile("mp4", 8 * MiB + 1)]).errors).toEqual({ "files[0]": ["Videos can be up to 8 MB."] });
  });

  it("allows one video only", () => {
    expect(validateFiles([sampleFile("webm"), sampleFile("mp4")]).errors).toEqual({ "files[1]": ["Only one video per report."] });
  });

  it("enforces the total only when every file was fine on its own", () => {
    const exact = [sampleFile("mp4", 7 * MiB), sampleFile("png", 2.5 * MiB)];
    expect(validateFiles(exact).errors).toEqual({});
    const tooMuch = [sampleFile("mp4", 7 * MiB), sampleFile("png", 3 * MiB)];
    expect(validateFiles(tooMuch).errors).toEqual({ files: ["Attachments can be up to 9.5 MB in total."] });
    expect(validateFiles([...tooMuch, sampleFile("png", 4 * MiB)]).errors).toEqual({ "files[2]": ["Pictures can be up to 3 MB."] });
  });
});
