import { describe, expect, it } from "vitest";
import { inlineDispatcher } from "../src/dispatch.js";
import { attachmentHeaders, createFeedbackHandler, type FeedbackHandlerOptions } from "../src/http.js";
import { TokenBucketRateLimiter } from "../src/rate-limit.js";
import { MemoryFeedbackStore, MemoryFileStore, RecordingNotifier, sampleFile, silentLogger } from "../src/testing.js";

const URL_ = "http://app.test/api/feedback";

function setup(overrides: Partial<FeedbackHandlerOptions> = {}) {
  const store = new MemoryFeedbackStore();
  const files = new MemoryFileStore();
  const notifier = new RecordingNotifier();
  const handler = createFeedbackHandler({
    store,
    files,
    notifiers: [notifier],
    dispatcher: inlineDispatcher,
    logger: silentLogger,
    rateLimiter: false,
    ...overrides,
  });
  return { store, files, notifier, handler };
}

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(URL_, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

function multipart(fields: Record<string, string>, files: Uint8Array[] = []) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const [i, f] of files.entries()) form.append("files", new Blob([f as BlobPart], { type: "image/png" }), `visitor-name-${i}.png`);
  return new Request(URL_, { method: "POST", body: form });
}

describe("createFeedbackHandler", () => {
  it("accepts JSON and answers 202 with the id", async () => {
    const { handler, store } = setup();
    const res = await handler(json({ category: "idea", message: "Dark mode please", page: "/settings" }));
    expect(res.status).toBe(202);
    const body = (await res.json()) as { id: string };
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(store.reports.get(body.id)).toMatchObject({ category: "idea", message: "Dark mode please", page: "/settings" });
  });

  it("accepts multipart with files, ignoring the visitor's file names and types", async () => {
    const { handler, store, notifier } = setup();
    const res = await handler(multipart({ message: "look", contactEmail: "a@b.co" }, [sampleFile("jpeg"), sampleFile("webm")]));
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    expect(store.reports.get(id)?.files.map((f) => f.key)).toEqual([`${id}/1.jpg`, `${id}/2.webm`]);
    expect(JSON.stringify([...store.reports.values()])).not.toContain("visitor-name");
    expect(notifier.notifications[0]?.files.map((f) => f.name)).toEqual(["1.jpg", "2.webm"]);
  });

  it("answers 400 problem details keyed by field", async () => {
    const { handler } = setup();
    const res = await handler(multipart({ message: " ", contactEmail: "nope" }, [new TextEncoder().encode("<svg/>")]));
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toEqual({
      type: "https://tools.ietf.org/html/rfc9110#section-15.5.1",
      title: "One or more validation errors occurred.",
      status: 400,
      errors: {
        message: ["Please tell us what happened."],
        contactEmail: ["That doesn't look like an email address."],
        "files[0]": ["Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached."],
      },
    });
  });

  it("answers 400 for unreadable JSON", async () => {
    const { handler } = setup();
    const res = await handler(new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: "{" }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: unknown }).errors).toEqual({ request: ["The report could not be read."] });
  });

  it("answers 415 for other body types", async () => {
    const { handler } = setup();
    const res = await handler(new Request(URL_, { method: "POST", headers: { "content-type": "text/plain" }, body: "hi" }));
    expect(res.status).toBe(415);
  });

  it("answers 405 for other methods", async () => {
    const { handler } = setup();
    const res = await handler(new Request(URL_));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("answers 413 when the body is over the limit, even without a Content-Length", async () => {
    const { handler, store } = setup({ limits: { maxRequestBytes: 1000 } });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(400));
        controller.close();
      },
    });
    const res = await handler(
      new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit),
    );
    expect(res.status).toBe(413);
    expect(store.reports.size).toBe(0);
  });

  it("answers 413 straight from a large Content-Length, and accepts a body at the exact limit", async () => {
    const exactPayload = JSON.stringify({ message: "ok" });
    const exactBytes = new TextEncoder().encode(exactPayload);
    const { handler } = setup({ limits: { maxRequestBytes: exactBytes.length } });
    expect((await handler(json({ message: "this is longer than ten bytes" }))).status).toBe(413);
    expect((await handler(json({ message: "ok" }))).status).toBe(202);
    const exactStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(exactBytes);
        controller.close();
      },
    });
    const streamed = await handler(
      new Request(URL_, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: exactStream,
        duplex: "half",
      } as RequestInit),
    );
    expect(streamed.status).toBe(202);
  });

  it("answers 429 with Retry-After past the rate limit, before reading the body", async () => {
    const { handler } = setup({
      rateLimiter: new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 0.1 }),
      clientKey: (req) => req.headers.get("x-test-client") ?? "?",
    });
    expect((await handler(json({ message: "1" }, { "x-test-client": "a" }))).status).toBe(202);
    const limited = await handler(json({ message: "2" }, { "x-test-client": "a" }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("10");
    expect((await handler(json({ message: "3" }, { "x-test-client": "b" }))).status).toBe(202);
  });

  it("rate-limits the whole endpoint by default", async () => {
    const { handler } = setup({ rateLimiter: undefined });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await handler(json({ message: `m${i}` }))).status);
    expect(statuses.filter((s) => s === 202)).toHaveLength(10);
    expect(statuses.at(-1)).toBe(429);
  });

  it("takes identity from the host, never the body, and the user agent only when asked", async () => {
    const { handler, store, notifier } = setup({
      identify: () => ({ reporterId: "u-42", reporterLabel: "ada" }),
      storeUserAgent: true,
    });
    const res = await handler(json({ message: "x", reporterId: "forged" }, { "user-agent": "TestAgent/1.0" }));
    const { id } = (await res.json()) as { id: string };
    expect(store.reports.get(id)).toMatchObject({ reporterId: "u-42", userAgent: "TestAgent/1.0" });
    expect(notifier.notifications[0]?.reporterLabel).toBe("ada");
  });

  it("answers 500 and notifies nobody when the store fails", async () => {
    const { handler, notifier } = setup({ store: { save: () => Promise.reject(new Error("db down")) } });
    const res = await handler(json({ message: "x" }));
    expect(res.status).toBe(500);
    expect(notifier.notifications).toHaveLength(0);
  });

  it("exposes the service for non-HTTP callers", async () => {
    const { handler } = setup();
    expect(await handler.service.submit({ message: "from a server action" })).toMatchObject({ ok: true });
  });
});

describe("safe downloads", () => {
  it("marks every response nosniff", async () => {
    const handler = createFeedbackHandler({ store: new MemoryFeedbackStore(), logger: silentLogger, rateLimiter: false });
    expect((await handler(json({ message: "ok" }))).headers.get("x-content-type-options")).toBe("nosniff");
    expect((await handler(json({ message: "" }))).headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("attachmentHeaders serves a stored file as a download of its own type", () => {
    expect(attachmentHeaders({ key: "3f2b/1.png", contentType: "image/png", size: 42 })).toEqual({
      "content-type": "image/png",
      "content-length": "42",
      "content-disposition": 'attachment; filename="1.png"',
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-store",
    });
    expect(attachmentHeaders({ key: 'a/"evil\r\n.png', contentType: "image/png", size: 1 })["content-disposition"]).toBe(
      'attachment; filename="evil.png"',
    );
  });
});
