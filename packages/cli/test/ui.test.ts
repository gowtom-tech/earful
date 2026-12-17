import http from "node:http";
import type { AddressInfo } from "node:net";
import { createTriageHandler, type FeedbackReport } from "@earful-dev/core";
import { MemoryFeedbackStore, MemoryFileStore } from "@earful-dev/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createUiHandler } from "../src/ui.js";

const BASE = "https://triage.example/api/feedback/triage";
const TOKEN = "secret-triage-token";
const shortRef = (r: FeedbackReport) => r.id.slice(0, 8);

const makeReport = (overrides: Partial<FeedbackReport> = {}): FeedbackReport => ({
  id: "3f2b8c1d-0000-4000-8000-000000000001",
  category: "bug",
  message: "Checkout button broken <script>alert(1)</script>",
  contactEmail: "private@example.com",
  page: "/checkout",
  reporterId: "user-42",
  userAgent: null,
  files: [],
  status: "new",
  createdAt: new Date("2026-12-16T12:00:00Z"),
  resolvedAt: null,
  resolution: null,
  ...overrides,
});

const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function setup(env: Record<string, string | undefined> = { EARFUL_URL: BASE, EARFUL_TOKEN: TOKEN, USER: "kevin" }) {
  const store = new MemoryFeedbackStore();
  const files = new MemoryFileStore();
  const triage = createTriageHandler({ store, files, tokens: [TOKEN], basePath: "/api/feedback/triage" });
  const upstreamCalls: { url: string; method?: string; headers?: HeadersInit; body?: BodyInit | null }[] = [];

  const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    upstreamCalls.push({ url: input, method: init?.method, headers: init?.headers, body: init?.body });
    return triage(new Request(input, init));
  };

  const handler = createUiHandler({ env, fetch: fakeFetch, version: "0.2.7" });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return { store, files, origin, upstreamCalls };
}

describe("earful ui", () => {
  it("serves the self-contained HTML inbox with security headers and never exposes EARFUL_TOKEN", async () => {
    const { origin } = await setup();
    const res = await fetch(`${origin}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    const html = await res.text();
    expect(html).toContain("Earful");
    expect(html).not.toContain(TOKEN);
  });

  it("proxies GET /api/reports and GET /api/reports/:ref with Bearer token", async () => {
    const { store, origin } = await setup();
    const r = makeReport();
    await store.save(r);

    const listRes = await fetch(`${origin}/api/reports?status=new&limit=20`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { id: string; contactEmail?: string }[];
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(r.id);
    expect(list[0]?.contactEmail).toBeUndefined();

    const detailRes = await fetch(`${origin}/api/reports/${shortRef(r)}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { id: string; message: string };
    expect(detail.id).toBe(r.id);
    expect(detail.message).toContain("Checkout button broken");
  });

  it("proxies attachment bytes safely with nosniff and restrictive CSP", async () => {
    const { store, files, origin } = await setup();
    const r = makeReport();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const stored = await files.save(r.id, [{ index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: png }]);
    await store.save({ ...r, files: stored });

    const res = await fetch(`${origin}/api/reports/${shortRef(r)}/files/1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
  });

  it("updates report status via POST /api/reports/:ref/status and sets default actor", async () => {
    const { store, origin, upstreamCalls } = await setup();
    const r = makeReport();
    await store.save(r);

    const res = await fetch(`${origin}/api/reports/${shortRef(r)}/status`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ status: "addressed", reason: "Fixed button", resolution: "Deployed fix." }),
    });
    expect(res.status).toBe(204);

    const updated = await store.find(r.id);
    expect(updated?.status).toBe("addressed");
    expect(updated?.resolution).toBe("Deployed fix.");

    const sent = JSON.parse(String(upstreamCalls.at(-1)?.body)) as { actor?: string; status?: string };
    expect(sent.actor).toBe("person:kevin");
  });

  it("rejects cross-origin POST requests to prevent local-port CSRF", async () => {
    const { store, origin } = await setup();
    const r = makeReport();
    await store.save(r);

    const res = await fetch(`${origin}/api/reports/${shortRef(r)}/status`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ status: "dismissed" }),
    });
    expect(res.status).toBe(403);
    expect((await store.find(r.id))?.status).toBe("new");
  });

  it("returns 503 JSON error when EARFUL_URL or EARFUL_TOKEN is missing", async () => {
    const { origin } = await setup({ EARFUL_URL: BASE });
    const res = await fetch(`${origin}/api/reports`);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("EARFUL_TOKEN");
  });
});
