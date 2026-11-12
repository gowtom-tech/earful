// The contract v1 suite: plain fetch calls against a contract host (docs/contract.md, "The
// contract host"), so a server in any language can be checked with Node alone.
import { readFileSync } from "node:fs";
import { MiB, pngDeclaring, sample, withTail, ZIP_TAIL } from "./files.mjs";

const messages = JSON.parse(readFileSync(new URL("../messages.json", import.meta.url), "utf8"));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALIDATION_TYPE = "https://tools.ietf.org/html/rfc9110#section-15.5.1";

class AssertionError extends Error {}

function assert(condition, message) {
  if (!condition) throw new AssertionError(message);
}

function equal(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${what}: expected ${e}, got ${a}`);
}

/** The cases, in order. Each gets a client bound to the base URL. */
export const cases = [];
const test = (name, fn) => cases.push({ name, fn });

function client(baseUrl) {
  const url = (path) => new URL(path, baseUrl).toString();

  const postJson = (body, path = "/feedback") =>
    fetch(url(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  /** files: [{ bytes, type?, name? }] */
  const postForm = (fields, files = [], path = "/feedback") => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    for (const [i, f] of files.entries()) {
      form.append("files", new Blob([f.bytes], { type: f.type ?? "application/octet-stream" }), f.name ?? `visitor-${i}.bin`);
    }
    return fetch(url(path), { method: "POST", body: form });
  };

  const inspect = async (id) => {
    const res = await fetch(url(`/__contract/reports/${id}`));
    assert(res.status === 200, `GET /__contract/reports/${id} answered ${res.status}`);
    return res.json();
  };

  const reset = async () => {
    const res = await fetch(url("/__contract/reset"), { method: "POST" });
    assert(res.ok, `POST /__contract/reset answered ${res.status}`);
  };

  return { url, postJson, postForm, inspect, reset };
}

async function accepted(res) {
  const text = await res.text();
  assert(res.status === 202, `expected 202, got ${res.status}: ${text.slice(0, 300)}`);
  const body = JSON.parse(text);
  assert(UUID.test(body.id ?? ""), `202 body should be {"id": "<uuid>"}, got ${text}`);
  return body.id;
}

async function problem(res, status) {
  const text = await res.text();
  assert(res.status === status, `expected ${status}, got ${res.status}: ${text.slice(0, 300)}`);
  const type = res.headers.get("content-type") ?? "";
  assert(type.includes("application/problem+json"), `expected application/problem+json, got ${type}`);
  const body = JSON.parse(text);
  equal(body.status, status, "problem status");
  assert(typeof body.title === "string" && body.title.length > 0, "problem has a title");
  return body;
}

async function validationErrors(res) {
  const body = await problem(res, 400);
  equal(body.type, VALIDATION_TYPE, "validation problem type");
  return body.errors;
}

// --- accepted reports -----------------------------------------------------------------------

test("JSON report: 202 with an id; stored with server-side defaults", async (c) => {
  const id = await accepted(await c.postJson({ message: "It broke" }));
  const { report, notifications } = await c.inspect(id);
  equal(report.id, id, "report.id");
  equal(report.message, "It broke", "report.message");
  equal(report.category, "other", "report.category");
  equal(report.status, "new", "report.status");
  equal(report.contactEmail, null, "report.contactEmail");
  equal(report.page, null, "report.page");
  equal(report.files, [], "report.files");
  assert(!Number.isNaN(Date.parse(report.createdAt)), "report.createdAt is ISO 8601");
  equal(notifications.length, 1, "notifications sent");
  equal(notifications[0].replyPossible, false, "replyPossible");
});

test("fields are normalised: trimmed message, category, page without query", async (c) => {
  const id = await accepted(
    await c.postJson({
      category: " BUG ",
      message: "  Checkout fails  ",
      contactEmail: " me@example.com ",
      page: "/checkout?token=secret#x",
    }),
  );
  const { report } = await c.inspect(id);
  equal(report.category, "bug", "category");
  equal(report.message, "Checkout fails", "message");
  equal(report.contactEmail, "me@example.com", "contactEmail");
  equal(report.page, "/checkout", "page");
});

test("unknown category becomes the last configured one", async (c) => {
  const id = await accepted(await c.postJson({ category: "praise", message: "x" }));
  equal((await c.inspect(id)).report.category, "other", "category");
});

test("page that is not a same-site path is dropped; long ones are cut", async (c) => {
  for (const page of ["https://evil.example/", "//evil.example/", "relative"]) {
    const id = await accepted(await c.postJson({ message: "x", page }));
    equal((await c.inspect(id)).report.page, null, `page ${page}`);
  }
  const id = await accepted(await c.postJson({ message: "x", page: `/${"p".repeat(300)}` }));
  equal((await c.inspect(id)).report.page.length, 200, "cut page length");
});

test("control characters are removed from the message; tab, newline and carriage return stay", async (c) => {
  const id = await accepted(await c.postJson({ message: "\u0000a\u0007b\u001b[31mc\u007fd\u0085e\u009ff\tg\nh\ri\u001b" }));
  equal((await c.inspect(id)).report.message, "ab[31mcdef\tg\nh\ri", "message");
  equal(
    await validationErrors(await c.postJson({ message: "\u0000\u001b\u0085\u009f" })),
    { message: [messages["message.required"]] },
    "only control characters",
  );
  await accepted(await c.postJson({ message: `${"m".repeat(2000)}\u0000\u001b\u009f` }));
});

test("one whitespace set is trimmed everywhere, whatever the language's own idea of it", async (c) => {
  const space = "\t\n\u000b\f\r \u0085        　﻿";
  const id = await accepted(
    await c.postJson({
      category: `${space}bug${space}`,
      message: `${space}x${space}`,
      contactEmail: `${space}me@example.com${space}`,
      page: `${space}/a${space}`,
    }),
  );
  const { report } = await c.inspect(id);
  equal(report.category, "bug", "category");
  equal(report.message, "x", "message");
  equal(report.contactEmail, "me@example.com", "contactEmail");
  equal(report.page, "/a", "page");
  for (const blank of ["﻿", "\u0085", "  　"]) {
    equal(
      await validationErrors(await c.postJson({ message: blank })),
      { message: [messages["message.required"]] },
      `blank ${JSON.stringify(blank)}`,
    );
  }
  await accepted(await c.postJson({ message: `${"m".repeat(2000)}\u0085﻿` }));
  const honest = await accepted(await c.postJson({ message: "not a bot", website: "﻿\u0085" }));
  equal((await c.inspect(honest)).report.message, "not a bot", "a whitespace-only honeypot is empty");
  await accepted(await c.postJson({ message: "hi", challengeToken: "\u0085pass﻿" }, "/feedback-challenged"));
});

test("a page with control, line-separator or bidi characters is dropped; a cut never splits a character", async (c) => {
  for (const page of ["/a\nb", "/a\rb", "/a\u0000", "/a\u001b[31m", "/a\u007f", "/a\u0085b", "/a b", "/a‮b", "/a⁦b", "/a‏b"]) {
    const id = await accepted(await c.postJson({ message: "x", page }));
    equal((await c.inspect(id)).report.page, null, `page ${JSON.stringify(page)}`);
  }
  const id = await accepted(await c.postJson({ message: "x", page: `/${"p".repeat(198)}\u{1f600}` }));
  equal((await c.inspect(id)).report.page, `/${"p".repeat(198)}`, "cut before the emoji, not inside it");
});

test("the reply email is stored but never reaches a notification", async (c) => {
  const id = await accepted(await c.postJson({ category: "idea", message: "Dark mode", contactEmail: "private.person@example.com" }));
  const { report, notifications } = await c.inspect(id);
  equal(report.contactEmail, "private.person@example.com", "stored email");
  equal(notifications[0].replyPossible, true, "replyPossible");
  assert(!JSON.stringify(notifications).includes("private.person"), "notification must not contain the email");
  assert(notifications[0].text.includes("Dark mode"), "notification text carries the message");
  assert(notifications[0].text.includes(id.replaceAll("-", "").slice(0, 8)), "notification text carries the short ref");
});

test("multipart without files is accepted", async (c) => {
  await accepted(await c.postForm({ message: "plain form" }));
});

test("files are typed by bytes and stored under server-chosen names", async (c) => {
  const files = [
    { bytes: sample("png", 1000), type: "video/mp4", name: "../../etc/passwd" },
    { bytes: sample("jpeg", 2000), type: "image/png", name: "holiday.png" },
    { bytes: sample("webm", 3000), type: "text/plain", name: "clip.txt" },
  ];
  const id = await accepted(await c.postForm({ message: "see attached" }, files));
  const { report, notifications } = await c.inspect(id);
  equal(
    report.files,
    [
      { key: `${id}/1.png`, contentType: "image/png", size: 1000 },
      { key: `${id}/2.jpg`, contentType: "image/jpeg", size: 2000 },
      { key: `${id}/3.webm`, contentType: "video/webm", size: 3000 },
    ],
    "stored files",
  );
  equal(
    notifications[0].files,
    [
      { name: "1.png", contentType: "image/png", size: 1000 },
      { name: "2.jpg", contentType: "image/jpeg", size: 2000 },
      { name: "3.webm", contentType: "video/webm", size: 3000 },
    ],
    "notification files",
  );
  const everything = JSON.stringify({ report, notifications });
  for (const name of ["passwd", "holiday", "clip.txt"]) assert(!everything.includes(name), `visitor file name ${name} must not be kept`);
});

test("every accepted kind is recognised", async (c) => {
  const kinds = [
    ["gif", "image/gif", "gif"],
    ["webp", "image/webp", "webp"],
    ["mp4", "video/mp4", "mp4"],
    ["quicktime", "video/mp4", "mp4"],
  ];
  for (const [kind, contentType, ext] of kinds) {
    const id = await accepted(await c.postForm({ message: kind }, [{ bytes: sample(kind) }]));
    equal((await c.inspect(id)).report.files, [{ key: `${id}/1.${ext}`, contentType, size: 512 }], `${kind} stored`);
  }
});

test("limits at their exact edges are accepted", async (c) => {
  await accepted(await c.postJson({ message: "m".repeat(2000) }));
  await accepted(await c.postForm({ message: "edge" }, [{ bytes: sample("png", 3 * MiB) }]));
  await accepted(await c.postForm({ message: "edge" }, [{ bytes: sample("mp4", 6.5 * MiB) }, { bytes: sample("png", 3 * MiB) }]));
});

test("data after a file's end is cut off before storing (polyglots)", async (c) => {
  const png = sample("png", 300);
  const id = await accepted(await c.postForm({ message: "zip after IEND" }, [{ bytes: withTail(png, ZIP_TAIL) }]));
  const { report, notifications } = await c.inspect(id);
  equal(report.files, [{ key: `${id}/1.png`, contentType: "image/png", size: 300 }], "stored without the tail");
  equal(notifications[0].files[0].size, 300, "sent without the tail");
});

test("every response is marked nosniff", async (c) => {
  const ok = await c.postJson({ message: "hi" });
  equal(ok.headers.get("x-content-type-options"), "nosniff", "202");
  const refused = await c.postJson({ message: "" });
  equal(refused.headers.get("x-content-type-options"), "nosniff", "400");
});

// --- refused reports ------------------------------------------------------------------------

test("400: damaged or incomplete files", async (c) => {
  const png = sample("png", 300);
  const errors = await validationErrors(await c.postForm({ message: "x" }, [{ bytes: sample("jpeg") }, { bytes: png.subarray(0, 290) }]));
  equal(errors, { "files[1]": [messages["file.malformed"]] }, "errors");
});

test("400: pictures declaring more pixels than the limits (decompression bombs)", async (c) => {
  const expected = { "files[0]": ["Pictures and videos can be up to 10000 pixels on a side and 40 megapixels."] };
  equal(await validationErrors(await c.postForm({ message: "x" }, [{ bytes: pngDeclaring(100000, 100000) }])), expected, "a side");
  equal(await validationErrors(await c.postForm({ message: "x" }, [{ bytes: pngDeclaring(9000, 9000) }])), expected, "the area");
  await accepted(await c.postForm({ message: "x" }, [{ bytes: pngDeclaring(10000, 4000) }]));
});

test("400: missing message", async (c) => {
  equal(await validationErrors(await c.postJson({ category: "bug" })), { message: [messages["message.required"]] }, "errors");
  equal(await validationErrors(await c.postForm({ message: "   " })), { message: [messages["message.required"]] }, "errors (blank)");
});

test("400: message too long", async (c) => {
  equal(
    await validationErrors(await c.postJson({ message: "m".repeat(2001) })),
    { message: ["Please keep it under 2000 characters."] },
    "errors",
  );
});

test("400: invalid reply email", async (c) => {
  for (const contactEmail of [
    "nope",
    "a@b",
    "a b@c.de",
    "<a@b.co>",
    "a\u00a0b@c.de",
    "a\ufeffb@c.de",
    "a\u0085b@c.de",
    "a\u2028b@c.de",
    "a\u0000b@c.de",
    "a\u202eb@c.de",
    "a\u200bb@c.de",
  ]) {
    equal(
      await validationErrors(await c.postJson({ message: "x", contactEmail })),
      { contactEmail: [messages["contactEmail.invalid"]] },
      contactEmail,
    );
  }
});

test("400: unsupported files, keyed by position, reported with text errors", async (c) => {
  const errors = await validationErrors(
    await c.postForm({ message: "" }, [{ bytes: sample("png") }, { bytes: sample("svg"), type: "image/png" }]),
  );
  equal(errors, { "files[1]": [messages["file.unsupported"]], message: [messages["message.required"]] }, "errors");
});

test("400: HEIC, Matroska and empty files are refused", async (c) => {
  for (const kind of ["heic", "mkv"]) {
    equal(
      await validationErrors(await c.postForm({ message: "x" }, [{ bytes: sample(kind) }])),
      { "files[0]": [messages["file.unsupported"]] },
      kind,
    );
  }
  equal(
    await validationErrors(await c.postForm({ message: "x" }, [{ bytes: new Uint8Array() }])),
    { "files[0]": [messages["file.empty"]] },
    "empty",
  );
});

test("400: more than three files", async (c) => {
  const four = [1, 2, 3, 4].map(() => ({ bytes: sample("png") }));
  equal(await validationErrors(await c.postForm({ message: "x" }, four)), { files: ["Please attach at most 3 files."] }, "errors");
});

test("400: picture and video size limits", async (c) => {
  equal(
    await validationErrors(await c.postForm({ message: "x" }, [{ bytes: sample("png", 3 * MiB + 1) }])),
    { "files[0]": ["Pictures can be up to 3 MB."] },
    "big picture",
  );
  equal(
    await validationErrors(await c.postForm({ message: "x" }, [{ bytes: sample("webm", 8 * MiB + 1) }])),
    { "files[0]": ["Videos can be up to 8 MB."] },
    "big video",
  );
});

test("400: one video per report", async (c) => {
  equal(
    await validationErrors(await c.postForm({ message: "x" }, [{ bytes: sample("webm") }, { bytes: sample("mp4") }])),
    { "files[1]": [messages["file.tooManyVideos"]] },
    "errors",
  );
});

test("400: total size, only when each file is fine alone", async (c) => {
  equal(
    await validationErrors(await c.postForm({ message: "x" }, [{ bytes: sample("mp4", 6.6 * MiB) }, { bytes: sample("png", 3 * MiB) }])),
    { files: ["Attachments can be up to 9.5 MB in total."] },
    "errors",
  );
});

test("400: unreadable JSON", async (c) => {
  const res = await fetch(c.url("/feedback"), { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  equal(await validationErrors(res), { request: [messages["request.malformed"]] }, "errors");
});

test("400: a JSON body that is not an object, or a field that is not a string", async (c) => {
  for (const body of ["[]", '"hello"', "null", '{"message": "x"} {}']) {
    const res = await fetch(c.url("/feedback"), { method: "POST", headers: { "content-type": "application/json" }, body });
    equal(await validationErrors(res), { request: [messages["request.malformed"]] }, `errors for ${body}`);
  }
  // A number or a list where text belongs counts as missing, never as its JSON text.
  for (const message of [12345, true, ["x"], { text: "x" }]) {
    equal(
      await validationErrors(await c.postJson({ message })),
      { message: [messages["message.required"]] },
      `errors for ${JSON.stringify(message)}`,
    );
  }
});

test("400: a multipart body of more than 1024 parts, however small", async (c) => {
  const fields = Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [`f${i}`, "x"]));
  equal(await validationErrors(await c.postForm({ message: "x", ...fields })), { request: [messages["request.malformed"]] }, "fields");
  const files = Array.from({ length: 1100 }, () => ({ bytes: new Uint8Array([1]) }));
  equal(await validationErrors(await c.postForm({ message: "x" }, files)), { request: [messages["request.malformed"]] }, "files");
  await accepted(await c.postForm({ message: "x", ...Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`f${i}`, "x"])) }));
});

test("400: JSON that is not valid UTF-8", async (c) => {
  const body = new Uint8Array([...new TextEncoder().encode('{"message":"a'), 0xff, 0xfe, ...new TextEncoder().encode('"}')]);
  const res = await fetch(c.url("/feedback"), { method: "POST", headers: { "content-type": "application/json" }, body });
  equal(await validationErrors(res), { request: [messages["request.malformed"]] }, "errors");
});

test("413: request body over 10 MiB", async (c) => {
  const body = await problem(await c.postForm({ message: "x" }, [{ bytes: sample("mp4", 11 * MiB) }]), 413);
  equal(body.errors, { request: [messages["request.tooLarge"]] }, "errors");
});

test("415: neither multipart nor JSON", async (c) => {
  const res = await fetch(c.url("/feedback"), { method: "POST", headers: { "content-type": "text/plain" }, body: "hello" });
  const body = await problem(res, 415);
  equal(body.errors, { request: [messages["request.unsupportedMediaType"]] }, "errors");
});

// --- spam: the honeypot and the human check (docs/spam.md) -----------------------------------

test("honeypot: a filled `website` field answers like a success, but nothing is stored or notified", async (c) => {
  for (const send of [
    () => c.postJson({ message: "Cheap followers", website: "https://spam.example" }),
    () => c.postForm({ message: "Cheap followers", website: "x" }),
  ]) {
    const id = await accepted(await send());
    const res = await fetch(c.url(`/__contract/reports/${id}`));
    equal(res.status, 404, "a honeypot submission is not stored (and so never notified)");
  }
});

test("honeypot: an empty `website` field is a normal report", async (c) => {
  const id = await accepted(await c.postJson({ message: "The map is blank", website: "" }));
  const { report } = await c.inspect(id);
  equal(report.message, "The map is blank", "stored");
});

test("human check: without a token, or with one the verifier refuses, 400 errors.challenge", async (c) => {
  for (const body of [{ message: "hi" }, { message: "hi", challengeToken: "fail" }, { message: "hi", challengeToken: "" }]) {
    const errors = await validationErrors(await c.postJson(body, "/feedback-challenged"));
    equal(errors.challenge, [messages["challenge.failed"]], `errors.challenge for ${JSON.stringify(body)}`);
  }
  const errors = await validationErrors(await c.postForm({ message: "hi", challengeToken: "fail" }, [], "/feedback-challenged"));
  equal(errors.challenge, [messages["challenge.failed"]], "multipart, refused token");
});

test("human check: a token the verifier accepts goes through, and is not stored", async (c) => {
  const id = await accepted(await c.postJson({ message: "Checkout fails", challengeToken: "pass" }, "/feedback-challenged"));
  const { report } = await c.inspect(id);
  equal(report.message, "Checkout fails", "stored");
  assert(!("challengeToken" in report), "the token is not part of the report");
  await accepted(await c.postForm({ message: "with a form", challengeToken: "pass" }, [], "/feedback-challenged"));
});

test("human check: the honeypot is decided first, so a bot learns nothing from the check", async (c) => {
  const id = await accepted(await c.postJson({ message: "spam", website: "x" }, "/feedback-challenged"));
  equal((await fetch(c.url(`/__contract/reports/${id}`))).status, 404, "not stored");
});

test("human check: without a verifier, a token is ignored", async (c) => {
  await accepted(await c.postJson({ message: "hi", challengeToken: "anything" }));
});

test("429: over the rate limit, with Retry-After", async (c) => {
  await accepted(await c.postJson({ message: "1" }, "/feedback-limited"));
  await accepted(await c.postJson({ message: "2" }, "/feedback-limited"));
  const res = await c.postJson({ message: "3" }, "/feedback-limited");
  const retryAfter = res.headers.get("retry-after");
  const body = await problem(res, 429);
  assert(/^\d+$/.test(retryAfter ?? "") && Number(retryAfter) >= 1, `Retry-After should be whole seconds >= 1, got ${retryAfter}`);
  equal(body.errors, { request: [messages["request.rateLimited"]] }, "errors");
});

// --- ordering and resilience ----------------------------------------------------------------

test("a failing file store keeps the report; the notification carries the files and says so", async (c) => {
  const id = await accepted(
    await c.postForm({ message: "with pics" }, [{ bytes: sample("png") }, { bytes: sample("gif") }], "/feedback-failing-files"),
  );
  const { report, notifications } = await c.inspect(id);
  equal(report.message, "with pics", "report kept");
  equal(report.files, [], "no stored files");
  equal(notifications[0].files.length, 2, "files still sent");
  equal(notifications[0].filesNote, "2 could not be stored; shown here only", "filesNote");
});

test("files that fail the virus scan are withheld; the report is kept and says so", async (c) => {
  const id = await accepted(
    await c.postForm({ message: "with pics" }, [{ bytes: sample("png") }, { bytes: sample("gif") }], "/feedback-infected"),
  );
  const { report, notifications } = await c.inspect(id);
  equal(report.message, "with pics", "report kept");
  equal(report.files, [], "nothing stored");
  equal(notifications[0].files, [], "nothing sent");
  equal(notifications[0].filesNote, "2 files withheld (failed scan)", "filesNote");
});

test("a failing notifier never fails the request", async (c) => {
  const id = await accepted(await c.postJson({ message: "chat is down" }, "/feedback-failing-notifier"));
  equal((await c.inspect(id)).report.message, "chat is down", "report kept");
});

// --- the triage API (docs/triage.md) --------------------------------------------------------
// Contract hosts mount it at /triage with the single bearer token "contract-token".

const TRIAGE_TOKEN = "contract-token";

function triage(c, path, { method = "GET", token = TRIAGE_TOKEN, body } = {}) {
  const headers = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return fetch(c.url(`/triage${path}`), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function triageJson(res) {
  const text = await res.text();
  assert(res.status === 200, `expected 200, got ${res.status}: ${text.slice(0, 300)}`);
  assert((res.headers.get("content-type") ?? "").includes("application/json"), "triage answers JSON");
  return JSON.parse(text);
}

const shortRefOf = (id) => id.replaceAll("-", "").slice(0, 8);

test("triage: every route needs the bearer token", async (c) => {
  const id = await accepted(await c.postJson({ message: "x" }));
  for (const [path, method, body] of [
    ["/reports", "GET"],
    [`/reports/${id}`, "GET"],
    [`/reports/${id}/files/1`, "GET"],
    [`/reports/${id}/status`, "POST", { status: "declined" }],
  ]) {
    for (const token of [null, "wrong-token", ""]) {
      const res = await triage(c, path, { method, token, body });
      await problem(res, 401);
      assert((res.headers.get("www-authenticate") ?? "").startsWith("Bearer"), `${method} ${path}: 401 says WWW-Authenticate: Bearer`);
    }
  }
  equal((await c.inspect(id)).report.status, "new", "nothing changed without the token");
});

test("triage: lists reports newest first, filtered by status, never with the reply email", async (c) => {
  const first = await accepted(
    await c.postJson({ message: "first", category: "bug", contactEmail: "private.person@example.com", page: "/a" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await accepted(await c.postJson({ message: "second" }));
  const res = await triage(c, "/reports");
  const list = await triageJson(res);
  equal(
    list.map((r) => r.id),
    [second, first],
    "newest first",
  );
  assert(!JSON.stringify(list).includes("private.person"), "the reply email is never returned");
  assert(!JSON.stringify(list).includes("contactEmail"), "no contactEmail field at all");
  const r = list[1];
  equal(
    {
      id: r.id,
      shortRef: r.shortRef,
      category: r.category,
      message: r.message,
      page: r.page,
      status: r.status,
      resolution: r.resolution,
      resolvedAt: r.resolvedAt,
      replyPossible: r.replyPossible,
      files: r.files,
    },
    {
      id: first,
      shortRef: shortRefOf(first),
      category: "bug",
      message: "first",
      page: "/a",
      status: "new",
      resolution: null,
      resolvedAt: null,
      replyPossible: true,
      files: [],
    },
    "report fields",
  );
  assert(!Number.isNaN(Date.parse(r.createdAt)), "createdAt is ISO 8601");
  equal(list[0].replyPossible, false, "replyPossible without an email");
  equal(await triageJson(await triage(c, "/reports?status=declined")), [], "status filter");
  equal(
    (await triageJson(await triage(c, "/reports?status=new&limit=1"))).map((x) => x.id),
    [second],
    "limit",
  );
});

test("triage: the list refuses an unknown status and a limit outside 1 to 200", async (c) => {
  for (const query of ["?status=closed", "?limit=0", "?limit=201", "?limit=ten"]) {
    await problem(await triage(c, `/reports${query}`), 400);
  }
  equal(await triageJson(await triage(c, "/reports?limit=200")), [], "200 is allowed");
});

test("triage: finds one report by id or short ref; 404 otherwise", async (c) => {
  const id = await accepted(await c.postJson({ message: "find me" }));
  equal((await triageJson(await triage(c, `/reports/${id}`))).message, "find me", "by id");
  equal((await triageJson(await triage(c, `/reports/${shortRefOf(id)}`))).id, id, "by short ref");
  await problem(await triage(c, `/reports/${crypto.randomUUID()}`), 404);
  await problem(await triage(c, "/reports/zzzzzzzz"), 404);
});

test("triage: serves a report's stored files as downloads, by position", async (c) => {
  const id = await accepted(await c.postForm({ message: "with pics" }, [{ bytes: sample("png") }, { bytes: sample("webm", 3000) }]));
  const report = await triageJson(await triage(c, `/reports/${id}`));
  equal(
    report.files.map((f) => [f.index, f.contentType]),
    [
      [1, "image/png"],
      [2, "video/webm"],
    ],
    "files listed with their position",
  );
  for (const f of report.files) {
    const res = await triage(c, `/reports/${id}/files/${f.index}`);
    assert(res.status === 200, `file ${f.index}: expected 200, got ${res.status}`);
    equal(res.headers.get("content-type"), f.contentType, `file ${f.index} content-type`);
    assert((res.headers.get("content-disposition") ?? "").startsWith("attachment"), `file ${f.index} is a download`);
    assert(
      !(res.headers.get("content-disposition") ?? "").includes(id),
      `file ${f.index}: the name never carries the report id or storage key`,
    );
    equal(res.headers.get("cache-control")?.includes("no-store"), true, `file ${f.index} is never cached`);
    equal(res.headers.get("x-content-type-options"), "nosniff", `file ${f.index} nosniff`);
    equal((await res.arrayBuffer()).byteLength, f.size, `file ${f.index} size`);
  }
  await problem(await triage(c, `/reports/${id}/files/3`), 404);
  await problem(await triage(c, `/reports/${id}/files/0`), 404);
  await problem(await triage(c, `/reports/${crypto.randomUUID()}/files/1`), 404);
});

test("triage: records a decision with its reason and links", async (c) => {
  const id = await accepted(await c.postJson({ message: "make it pink" }));
  const decision = {
    status: "in_progress",
    resolution: "draft PR opened",
    actor: "agent:contract",
    reason: "A small, safe change",
    links: [{ rel: "pull-request", href: "https://github.com/example/repo/pull/1" }],
  };
  const res = await triage(c, `/reports/${shortRefOf(id)}/status`, { method: "POST", body: decision });
  assert(res.status === 204, `expected 204, got ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const working = await triageJson(await triage(c, `/reports/${id}`));
  equal([working.status, working.resolution, working.resolvedAt], ["in_progress", "draft PR opened", null], "in progress is open");

  const declined = await triage(c, `/reports/${id}/status`, {
    method: "POST",
    body: { status: "declined", resolution: "not worth doing" },
  });
  assert(declined.status === 204, `declined: expected 204, got ${declined.status}`);
  const done = await triageJson(await triage(c, `/reports/${id}`));
  equal([done.status, done.resolution], ["declined", "not worth doing"], "declined");
  assert(!Number.isNaN(Date.parse(done.resolvedAt)), "declined is resolved");

  const reopened = await triage(c, `/reports/${id}/status`, {
    method: "POST",
    body: { status: "new", actor: "person:owner", reason: "worth another look" },
  });
  assert(reopened.status === 204, `reopen: expected 204, got ${reopened.status}`);
  equal((await triageJson(await triage(c, `/reports/${id}`))).resolvedAt, null, "reopened is open again");
});

test("triage: refuses a malformed decision and an unknown report", async (c) => {
  const id = await accepted(await c.postJson({ message: "x" }));
  for (const body of [
    {},
    { status: "closed" },
    { status: "declined", links: [{ rel: "pull-request", href: "javascript:alert(1)" }] },
    { status: "declined", links: [{ rel: "", href: "https://example.com" }] },
    { status: "declined", reason: "r".repeat(2001) },
  ]) {
    await problem(await triage(c, `/reports/${id}/status`, { method: "POST", body }), 400);
  }
  equal((await c.inspect(id)).report.status, "new", "nothing changed");
  await problem(await triage(c, `/reports/${crypto.randomUUID()}/status`, { method: "POST", body: { status: "declined" } }), 404);
});

/**
 * Runs every case against a contract host. Returns [{ name, ok, error? }].
 * `only` keeps the cases whose names contain it, `skip` leaves out those that do (e.g. "triage:"
 * while a new implementation has no triage API yet).
 */
export async function runSuite(baseUrl, { only, skip } = {}) {
  const c = client(baseUrl);
  const results = [];
  for (const { name, fn } of cases) {
    if (only && !name.includes(only)) continue;
    if (skip && name.includes(skip)) continue;
    try {
      await c.reset();
      await fn(c);
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error: error instanceof AssertionError ? error.message : String(error?.stack ?? error) });
    }
  }
  return results;
}
