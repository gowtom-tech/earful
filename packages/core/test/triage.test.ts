import { describe, expect, it } from "vitest";
import { createTriageHandler, withEvents } from "../src/index.js";
import { MemoryFeedbackStore, MemoryFileStore } from "../src/testing.js";
import type { FeedbackReport } from "../src/types.js";

// The HTTP behaviour is the contract suite's (contract/suite/suite.mjs, "triage:"); these cover
// what a contract host cannot show.

const report = (over: Partial<FeedbackReport> = {}): FeedbackReport => ({
  id: crypto.randomUUID(),
  category: "bug",
  message: "It broke",
  contactEmail: null,
  page: "/",
  reporterId: null,
  userAgent: null,
  files: [],
  status: "new",
  createdAt: new Date("2026-11-09T10:00:00Z"),
  resolvedAt: null,
  resolution: null,
  ...over,
});

const post = (path: string, token: string, body: unknown) =>
  new Request(`http://app.test${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("createTriageHandler", () => {
  it("refuses to start without a token, so the API is never open by accident", () => {
    expect(() => createTriageHandler({ store: new MemoryFeedbackStore(), tokens: [] })).toThrow(/token/);
    expect(() => createTriageHandler({ store: new MemoryFeedbackStore(), tokens: [" "] })).toThrow(/token/);
  });

  it("accepts any of its tokens", async () => {
    const store = new MemoryFeedbackStore();
    const handler = createTriageHandler({
      store,
      files: new MemoryFileStore(),
      tokens: ["agent-token", "owner-token"],
      basePath: "/api/triage",
    });
    for (const token of ["agent-token", "owner-token"]) {
      const res = await handler(new Request("http://app.test/api/triage/reports", { headers: { authorization: `Bearer ${token}` } }));
      expect(res.status).toBe(200);
    }
    const outside = await handler(new Request("http://app.test/elsewhere/reports", { headers: { authorization: "Bearer agent-token" } }));
    expect(outside.status).toBe(404);
    const lookalike = await handler(
      new Request("http://app.test/api/triagex/reports", { headers: { authorization: "Bearer agent-token" } }),
    );
    expect(lookalike.status).toBe(404);
    const wrong = await handler(new Request("http://app.test/api/triage/reports", { headers: { authorization: "Bearer agent-tokenx" } }));
    expect(wrong.status).toBe(401);
  });

  it("serves from the root when there is no base path", async () => {
    const handler = createTriageHandler({ store: new MemoryFeedbackStore(), tokens: ["t"] });
    const res = await handler(new Request("http://app.test/reports", { headers: { authorization: "Bearer t" } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("puts who decided, why and the links on the status_changed event", async () => {
    const raw = new MemoryFeedbackStore();
    const store = withEvents(raw, { source: "https://shop.example", publishers: [{ name: "agent", publish: async () => {} }] });
    const r = report();
    await raw.save(r);
    const handler = createTriageHandler({ store, tokens: ["t"], basePath: "/triage" });

    const res = await handler(
      post(`/triage/reports/${r.id}/status`, "t", {
        status: "in_progress",
        resolution: "draft PR opened",
        actor: "agent:devbox",
        reason: "A small, safe change",
        links: [{ rel: "pull-request", href: "https://github.com/example/repo/pull/7" }],
      }),
    );

    expect(res.status).toBe(204);
    const [delivery] = await raw.claimPending("agent", 10, new Date(), 60_000);
    expect(JSON.parse(delivery!.payload).data).toMatchObject({
      status: "in_progress",
      previousStatus: "new",
      resolution: "draft PR opened",
      actor: "agent:devbox",
      reason: "A small, safe change",
      links: [{ rel: "pull-request", href: "https://github.com/example/repo/pull/7" }],
    });
  });
});

describe("createTriageHandler, request by request", () => {
  const get = (path: string, auth = "Bearer t") => new Request(`http://app.test/api/triage${path}`, { headers: { authorization: auth } });
  const raw = (path: string, body: string) =>
    new Request(`http://app.test/api/triage${path}`, { method: "POST", headers: { authorization: "Bearer t" }, body });
  const setup = (withFiles = true) => {
    const store = new MemoryFeedbackStore();
    const files = new MemoryFileStore();
    const handler = createTriageHandler({ store, files: withFiles ? files : undefined, tokens: ["t"], basePath: "/api/triage/" });
    return { store, files, handler };
  };

  it("never caches, and takes any case of Bearer but nothing else", async () => {
    const { handler } = setup();
    const res = await handler(get("/reports", "bearer t"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await handler(get("/reports", "Basic dDp0"))).status).toBe(401);
    expect((await handler(get("/reports", "Basic x Bearer t"))).status).toBe(401);
    expect((await handler(get("/reports", "Bearer t trailing"))).status).toBe(401);
    expect((await handler(get("/reports", ""))).headers.get("www-authenticate")).toBe("Bearer");
    expect((await handler(get("/elsewhere"))).status).toBe(404);
  });

  it.each(["status=closed", "limit=0", "limit=201", "limit=1.5", "limit=x"])("refuses the filter %s", async (query) => {
    const { handler } = setup();
    const res = await handler(get(`/reports?${query}`));
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  it("serves files as downloads named by position, and 404s what is not there", async () => {
    const { store, files, handler } = setup();
    const r = report();
    const stored = await files.save(r.id, [
      { index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: new Uint8Array([1, 2, 3]) },
    ]);
    await store.save({ ...r, files: stored });
    const res = await handler(get(`/reports/${r.id}/files/1`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="1.png"');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    for (const n of ["0", "2", "x", "1e0"]) expect((await handler(get(`/reports/${r.id}/files/${n}`))).status).toBe(404);
    expect((await handler(get(`/reports/${crypto.randomUUID()}/files/1`))).status).toBe(404);
    await files.delete([stored[0]!.key]);
    expect((await handler(get(`/reports/${r.id}/files/1`))).status).toBe(404);
    const without = setup(false);
    await without.store.save({ ...r, files: stored });
    expect((await without.handler(get(`/reports/${r.id}/files/1`))).status).toBe(404);
  });

  it.each([
    ["not json", undefined],
    ["[]", undefined],
    ["{}", "status"],
    ['{"status":7}', "status"],
    ['{"status":"closed"}', "status"],
    ['{"status":"declined","resolution":5}', "resolution"],
    [`{"status":"declined","resolution":"${"x".repeat(501)}"}`, "resolution"],
    ['{"status":"declined","actor":""}', "actor"],
    ['{"status":"declined","actor":5}', "actor"],
    ['{"status":"declined","reason":[]}', "reason"],
    [`{"status":"declined","reason":"${"x".repeat(2001)}"}`, "reason"],
    ['{"status":"declined","links":{}}', "links"],
    [`{"status":"declined","links":[${Array(11).fill('{"rel":"pr","href":"https://x.example/1"}').join(",")}]}`, "links"],
    ['{"status":"declined","links":[{"rel":"pr","href":"ftp://x.example/1"}]}', "links[0]"],
    ['{"status":"declined","links":[{"rel":"","href":"https://x.example/1"}]}', "links[0]"],
    ['{"status":"declined","links":[{"rel":"pr","href":"not a url"}]}', "links[0]"],
    ['{"status":"declined","links":["https://x.example/1"]}', "links[0]"],
  ])("refuses the decision %s before looking for the report", async (body, field) => {
    const { handler } = setup();
    const res = await handler(raw(`/reports/${crypto.randomUUID()}/status`, body));
    expect(res.status).toBe(400);
    if (field) expect(Object.keys(((await res.json()) as { errors: Record<string, string[]> }).errors)).toContain(field);
  });

  it("records a decision by short ref, with nulls for what it leaves out, and 404s an unknown report", async () => {
    const { store, handler } = setup();
    const r = report();
    await store.save(r);
    expect((await handler(raw(`/reports/${crypto.randomUUID()}/status`, '{"status":"declined"}'))).status).toBe(404);
    const res = await handler(
      raw(`/reports/${r.id.replaceAll("-", "").slice(0, 8)}/status`, '{"status":"declined","resolution":null,"actor":null,"reason":null}'),
    );
    expect(res.status).toBe(204);
    expect(await store.find(r.id)).toMatchObject({ status: "declined", resolution: null });
  });
});

describe("withEvents and purging", () => {
  it("says so when the store underneath cannot purge delivered events", async () => {
    const inner = new MemoryFeedbackStore();
    const legacy = new Proxy(inner, { get: (t, p) => (p === "purgeDelivered" ? undefined : Reflect.get(t, p, t)) });
    const store = withEvents(legacy, { source: "https://shop.test", publishers: [{ name: "agent", publish: async () => {} }] });
    await expect(store.purgeDelivered!(new Date())).rejects.toThrow(/cannot purge/);
  });
});
