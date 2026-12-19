import { describe, expect, it } from "vitest";
import { createDiagnosticsCollector, formatDiagnostics, scrubDiagnosticText } from "../src/diagnostics.js";

describe("@earful-dev/widget/diagnostics", () => {
  it("scrubs query strings, bearer/basic tokens, and email addresses", () => {
    const out = scrubDiagnosticText(
      "Failed https://app.example/pay?token=secret#frag with Bearer eyJhbGciOiJIUzI1NiJ9 for alice@example.com",
    );
    expect(out).toContain("https://app.example/pay");
    expect(out).not.toContain("token=secret");
    expect(out).not.toContain("eyJhbGci");
    expect(out).toContain("Bearer [redacted]");
    expect(out).not.toContain("alice@example.com");
    expect(out).toContain("[redacted-email]");
  });

  it("enforces ring buffer size and captures console.error and failed fetch pathnames without query params", async () => {
    const logs: unknown[][] = [];
    const fakeGlobal = {
      console: {
        error: (...args: unknown[]) => logs.push(args),
      },
      fetch: async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/ok")) return new Response("ok", { status: 200 });
        return new Response("boom", { status: 502 });
      },
    } as unknown as typeof globalThis;

    const collector = createDiagnosticsCollector({ maxEntries: 2, captureWindowErrors: false });
    const uninstall = collector.install(fakeGlobal);
    try {
      fakeGlobal.console.error("first error");
      fakeGlobal.console.error("second error for bob@test.ie");
      await fakeGlobal.fetch("https://app.example/api/ok?x=1");
      await fakeGlobal.fetch("https://app.example/api/checkout?secret=123", { method: "POST" });
    } finally {
      uninstall();
    }

    expect(logs).toHaveLength(2);
    const snap = collector.snapshot();
    expect(snap).toHaveLength(2);
    expect(snap[0]?.summary).toBe("second error for [redacted-email]");
    expect(snap[1]).toMatchObject({ kind: "fetch", summary: "POST /api/checkout -> 502" });
  });

  it("wraps JSON and FormData submissions with valid W3C traceparent and diagnostics within maxMessageLength", async () => {
    const collector = createDiagnosticsCollector();
    collector.record("error", "TypeError: Cannot read properties of undefined");

    const seen: { headers: Headers; body: BodyInit | null | undefined }[] = [];
    const baseFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ headers: new Headers(init?.headers), body: init?.body });
      return new Response(JSON.stringify({ id: "1" }), { status: 201 });
    }) as typeof fetch;

    const tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const wrapped = collector.wrapFetcher(baseFetch, {
      traceparent: () => tp,
      sessionId: () => "sess-123",
      maxMessageLength: 200,
    });

    await wrapped("/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ category: "bug", message: "Button broke" }),
    });

    expect(seen[0]?.headers.get("traceparent")).toBe(tp);
    const sentJson = JSON.parse(String(seen[0]?.body)) as { message: string };
    expect(sentJson.message).toContain("Button broke");
    expect(sentJson.message).toContain("--- Diagnostics ---");
    expect(sentJson.message).toContain(`traceparent: ${tp}`);
    expect(sentJson.message).toContain("session: sess-123");
    expect(sentJson.message).toContain("[error] TypeError: Cannot read properties of undefined");
    expect(sentJson.message.length).toBeLessThanOrEqual(200);

    const form = new FormData();
    form.append("category", "bug");
    form.append("message", "With file");
    await wrapped("/api/feedback", { method: "POST", body: form });
    const secondBody = seen[1]?.body;
    expect(secondBody).toBeInstanceOf(FormData);
    expect(String((secondBody as FormData).get("message"))).toContain("--- Diagnostics ---");
  });

  it("drops invalid traceparent headers and emits nothing when buffer and metadata are empty", () => {
    expect(formatDiagnostics([], { traceparent: "00-00000000000000000000000000000000-00f067aa0ba902b7-01" })).toBe("");
    expect(scrubDiagnosticText("a".repeat(250), 20)).toBe(`${"a".repeat(19)}…`);
    expect(scrubDiagnosticText("   ", 20)).toBe("");
  });

  it("captures window error and unhandledrejection events, network errors, Request/URL fetch inputs, and clears buffer", async () => {
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeGlobal = {
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
      console: {
        error: (..._args: unknown[]) => {},
      },
      fetch: async (input: RequestInfo | URL) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (raw.includes("/boom")) throw new TypeError("offline");
        if (raw.includes("/weird")) throw "string-failure";
        return new Response("fail", { status: 500 });
      },
    } as unknown as typeof globalThis;

    const collector = createDiagnosticsCollector({ maxEntries: 20, maxEntryLength: 100 });
    const uninstall = collector.install(fakeGlobal);
    try {
      for (const fn of listeners.get("error") ?? []) {
        fn({ error: new RangeError("bad index"), message: "fallback" } as unknown as Event);
        fn({ error: null, message: "script error" } as unknown as Event);
        fn({ error: null, message: "" } as unknown as Event);
      }
      for (const fn of listeners.get("unhandledrejection") ?? []) {
        fn({ reason: new Error("rejected boom") } as unknown as Event);
        fn({ reason: "plain rejection" } as unknown as Event);
        fn({ reason: undefined } as unknown as Event);
      }
      fakeGlobal.console.error(new Error("console err"), "extra");
      await fakeGlobal.fetch(new URL("https://app.example/url-fail?token=abc"));
      await fakeGlobal.fetch(new Request("https://app.example/req-fail?k=v", { method: "DELETE" }));
      await expect(fakeGlobal.fetch("https://app.example/boom?x=1")).rejects.toThrow("offline");
      await expect(fakeGlobal.fetch("https://app.example/weird")).rejects.toBe("string-failure");
      await fakeGlobal.fetch("http://[::1/bad-url?x=1").catch(() => {});
    } finally {
      uninstall();
    }

    const entries = collector.snapshot();
    expect(entries.map((e) => `${e.kind}:${e.summary}`)).toEqual(
      expect.arrayContaining([
        "error:RangeError: bad index",
        "error:script error",
        "error:Uncaught error",
        "rejection:Error: rejected boom",
        "rejection:plain rejection",
        "rejection:Unhandled rejection",
        "console:Error: console err extra",
        "fetch:GET /url-fail -> 500",
        "fetch:DELETE /req-fail -> 500",
        "fetch:GET /boom -> network error (TypeError)",
        "fetch:GET /weird -> network error (Error)",
      ]),
    );

    collector.clear();
    expect(collector.snapshot()).toEqual([]);
  });

  it("handles missing globals, edge-case bodies, truncation, and existing traceparent headers safely", async () => {
    const emptyGlobal = {} as unknown as typeof globalThis;
    const collector = createDiagnosticsCollector({ captureWindowErrors: true, captureConsoleErrors: true, captureFailedFetch: true });
    const uninstallEmpty = collector.install(emptyGlobal);
    uninstallEmpty();

    const optOut = createDiagnosticsCollector({ captureWindowErrors: false, captureConsoleErrors: false, captureFailedFetch: false });
    optOut.install(emptyGlobal)();

    collector.record("error", "   ");
    expect(collector.snapshot()).toEqual([]);
    collector.record("error", "Something broke in checkout");

    const seen: { headers: Headers; body: BodyInit | null | undefined }[] = [];
    const baseFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ headers: new Headers(init?.headers), body: init?.body });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const existingTp = "00-11111111111111111111111111111111-2222222222222222-01";
    const newTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const wrapped = collector.wrapFetcher(baseFetch, { traceparent: () => newTp, maxMessageLength: 40 });

    // Preserves existing traceparent header and handles non-JSON string, JSON without message, FormData without message, null body, Blob body, and tight truncation
    await wrapped("/api/feedback", { method: "POST", headers: { traceparent: existingTp }, body: "not-json" });
    await wrapped("/api/feedback", { method: "POST", body: JSON.stringify({ category: "bug" }) });
    await wrapped("/api/feedback", { method: "POST", body: JSON.stringify({ message: "a".repeat(40) }) });
    await wrapped("/api/feedback", { method: "POST", body: JSON.stringify({ message: "short" }) });
    await wrapped("/api/feedback", { method: "POST", body: JSON.stringify({ message: "a".repeat(25) }) });
    const noMsgForm = new FormData();
    noMsgForm.append("category", "bug");
    await wrapped("/api/feedback", { method: "POST", body: noMsgForm });
    await wrapped("/api/feedback", { method: "POST", body: null });
    await wrapped("/api/feedback", { method: "POST", body: new Blob(["hi"]) });

    expect(seen[0]?.headers.get("traceparent")).toBe(existingTp);
    expect(seen[0]?.body).toBe("not-json");
    expect(seen[1]?.body).toBe(JSON.stringify({ category: "bug" }));
    expect(JSON.parse(String(seen[2]?.body)).message).toBe("a".repeat(40));
    expect(JSON.parse(String(seen[3]?.body)).message).toMatch(/…$/);
    expect(JSON.parse(String(seen[4]?.body)).message).toBe("a".repeat(25));
    expect(seen[5]?.body).toBe(noMsgForm);
    expect(seen[6]?.body).toBeNull();
    expect(seen[7]?.body).toBeInstanceOf(Blob);
  });
});
