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
  });
});
