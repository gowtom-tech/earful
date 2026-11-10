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
