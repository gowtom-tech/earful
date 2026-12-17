// The example agent (docs/agents.md): it takes report events from Earful's webhook publisher, reads
// the report through the triage API, asks `decide` what to do, and records that decision, with who
// and why, in the visitor's trace. These tests are its contract; read them before changing it.
import { createServer, type Server } from "node:http";
import { signWebhook } from "@earful-dev/webhook";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error because: a plain .mjs example with JSDoc types, no declaration file
import { createAgent } from "../agent.mjs";

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const TRIAGE = "https://shop.example/feedback/triage";
const TOKEN = "triage-token-0123456789abcdefghijklmnop";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const REF = "3f2b8c1d";
const REPORT = {
  id: "3f2b8c1d-5e6a-4b7c-9d0e-1f2a3b4c5d6e",
  shortRef: REF,
  category: "bug",
  message: "Pay does nothing",
  page: "/checkout",
  status: "new",
};

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

function fakeTriage() {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    calls.push({ url, method: init.method ?? "GET", headers, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url === `${TRIAGE}/reports/${REF}` && (init.method ?? "GET") === "GET") return Response.json(REPORT);
    if (url === `${TRIAGE}/reports/${REF}/status`) return new Response(null, { status: 204 });
    return new Response(null, { status: 404 });
  };
  return { calls, fetch };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function start(decide: (report: typeof REPORT) => unknown) {
  const triage = fakeTriage();
  const logs: string[] = [];
  const agent = createAgent({
    secret: SECRET,
    triageUrl: TRIAGE,
    triageToken: TOKEN,
    decide,
    fetch: triage.fetch,
    log: (m: string) => logs.push(m),
  });
  const server = createServer(agent.handle);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function post(event: object, { id = crypto.randomUUID(), secret = SECRET } = {}) {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const signature = await signWebhook(secret, id, ts, body);
    return fetch(`${base}/events`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": signature },
    });
  }
  return { agent, triage, logs, base, post };
}

const created = (extra: object = {}) => ({
  specversion: "1.0",
  id: `${REPORT.id}:dev.earful.report.created.v1:1`,
  type: "dev.earful.report.created.v1",
  traceparent: `00-${TRACE}-00f067aa0ba902b7-01`,
  data: { reportId: REPORT.id, shortRef: REF, category: "bug" },
  ...extra,
});

describe("example agent", () => {
  it("reads the report, asks decide, and records the decision with who and why, in the visitor's trace", async () => {
    const seen: unknown[] = [];
    const s = await start(async (report) => {
      seen.push(report);
      return { status: "declined", reason: "Works as designed", resolution: "Not a bug" };
    });
    expect((await s.post(created())).status).toBe(202);
    await s.agent.idle();

    expect(seen).toEqual([REPORT]);
    const [read, write] = s.triage.calls;
    expect(read).toMatchObject({ url: `${TRIAGE}/reports/${REF}`, method: "GET" });
    expect(write).toMatchObject({ url: `${TRIAGE}/reports/${REF}/status`, method: "POST" });
    expect(write?.body).toEqual({ status: "declined", reason: "Works as designed", resolution: "Not a bug", actor: "agent:example" });
    for (const c of [read, write]) {
      expect(c?.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(c?.headers.traceparent).toMatch(new RegExp(`^00-${TRACE}-[0-9a-f]{16}-01$`));
    }
    expect(read?.headers.traceparent).toBe(write?.headers.traceparent);
    expect(read?.headers.traceparent).not.toBe(`00-${TRACE}-00f067aa0ba902b7-01`);
    expect(s.logs.join("\n")).not.toContain(TOKEN);
  });

  it("refuses an unsigned or wrongly signed event with 401 and does nothing", async () => {
    const s = await start(async () => ({ status: "declined", reason: "x" }));
    expect((await s.post(created(), { secret: `whsec_${Buffer.alloc(32, 8).toString("base64")}` })).status).toBe(401);
    const base = s.base;
    expect((await fetch(`${base}/events`, { method: "POST", body: JSON.stringify(created()) })).status).toBe(401);
    await s.agent.idle();
    expect(s.triage.calls).toEqual([]);
  });

  it("handles a redelivered event once, and ignores status changes and other types", async () => {
    let decided = 0;
    const s = await start(async () => {
      decided++;
      return null;
    });
    const id = crypto.randomUUID();
    expect((await s.post(created(), { id })).status).toBe(202);
    expect((await s.post(created(), { id })).status).toBe(204);
    expect(
      (await s.post({ ...created(), type: "dev.earful.report.status_changed.v1", data: { shortRef: REF, status: "declined" } })).status,
    ).toBe(204);
    expect((await s.post({ ...created(), type: "com.example.other" })).status).toBe(204);
    await s.agent.idle();
    expect(decided).toBe(1);
  });

  it("decide returning null leaves the report for a person; decide throwing does too, and the agent carries on", async () => {
    const answers = [null, new Error("model unavailable"), { status: "in_progress", reason: "Looking into it" }];
    const s = await start(async () => {
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    });
    for (let i = 0; i < 3; i++) await s.post(created());
    await s.agent.idle();
    const writes = s.triage.calls.filter((c) => c.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.body).toMatchObject({ status: "in_progress", reason: "Looking into it" });
    expect(s.logs.some((l) => l.includes("model unavailable"))).toBe(true);
  });

  it("an event without a well-formed trace is handled untraced", async () => {
    const s = await start(async () => ({ status: "declined", reason: "x" }));
    await s.post(created({ traceparent: "not-a-trace" }));
    await s.agent.idle();
    expect(s.triage.calls.every((c) => c.headers.traceparent === undefined)).toBe(true);
  });

  it("works a report without anyone calling idle(): a real server never does", async () => {
    let decided!: () => void;
    const done = new Promise<void>((r) => {
      decided = r;
    });
    const s = await start(async () => {
      decided();
      return null;
    });
    await s.post(created());
    await done; // times out (the test fails) if jobs only ran inside idle()
  });

  it("answers only POST /events", async () => {
    const s = await start(async () => null);
    expect((await fetch(`${s.base}/events`)).status).toBe(405);
    expect((await fetch(`${s.base}/elsewhere`, { method: "POST" })).status).toBe(404);
  });
});
