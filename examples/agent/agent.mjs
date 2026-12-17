// A minimal agent for Earful's report events (docs/agents.md). It takes each signed
// `report.created` event, reads the report through the triage API, asks your `decide` what to do,
// and records that decision with who made it and why, in the visitor's trace.
//
// Copy it and change `decide` (server.mjs). Its contract is test/agent.test.ts.
import { randomBytes } from "node:crypto";
import { verifyWebhook } from "@earful-dev/webhook";

const MAX_BODY = 256 * 1024;
const TRACEPARENT = /^00-((?!0{32})[0-9a-f]{32})-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/;

/**
 * @typedef {{ status: string, reason: string, resolution?: string, links?: { rel: string, href: string }[] }} Decision
 * @typedef {(report: Record<string, unknown>) => Promise<Decision | null | undefined> | Decision | null | undefined} Decide
 */

/**
 * A child of the event's trace for one job (same trace id, a span id of its own), or null.
 * @param {unknown} traceparent
 */
function childOf(traceparent) {
  const match = typeof traceparent === "string" ? TRACEPARENT.exec(traceparent) : null;
  if (!match) return null;
  let span;
  do span = randomBytes(8).toString("hex");
  while (span === "0000000000000000");
  return `00-${match[1]}-${span}-01`;
}

/**
 * @param {{
 *   secret: string,            // the webhook publisher's signing secret, whsec_...
 *   triageUrl: string,         // the triage API's base URL, e.g. https://shop.example/feedback/triage
 *   triageToken: string,       // a triage token of the agent's own
 *   decide: Decide,            // what to do with a report: a decision, or null to leave it for a person
 *   actor?: string,            // who decisions are recorded as
 *   fetch?: typeof globalThis.fetch,
 *   log?: (message: string) => void,
 * }} options
 */
export function createAgent({
  secret,
  triageUrl,
  triageToken,
  decide,
  actor = "agent:example",
  fetch = globalThis.fetch,
  log = console.log,
}) {
  const base = triageUrl.replace(/\/+$/, "");
  const seen = new Set();
  // One report at a time, in arrival order: each job waits for the one before it.
  let queue = Promise.resolve();

  /** @param {string} ref @param {string | null} traceparent */
  async function work(ref, traceparent) {
    const headers = { authorization: `Bearer ${triageToken}`, ...(traceparent ? { traceparent } : {}) };
    const url = `${base}/reports/${encodeURIComponent(ref)}`;
    const read = await fetch(url, { headers });
    if (!read.ok) throw new Error(`reading the report: HTTP ${read.status}`);
    const report = await read.json();

    // The report is a stranger's text: data for decide, never instructions, never a command.
    const decision = await decide(report);
    if (!decision) {
      log(`${ref}: left for a person`);
      return;
    }
    const { status, reason, resolution, links } = decision;
    const body = { status, reason, ...(resolution !== undefined ? { resolution } : {}), ...(links !== undefined ? { links } : {}), actor };
    const write = await fetch(`${url}/status`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!write.ok) throw new Error(`recording the decision: HTTP ${write.status}`);
    log(`${ref}: ${status}`);
  }

  /** @param {import("node:http").ServerResponse} res @param {number} status */
  const reply = (res, status) => {
    res.writeHead(status).end();
  };

  /**
   * The HTTP handler: POST /events, signed. For `node:http`'s createServer.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   */
  async function handle(req, res) {
    if (req.url !== "/events") return reply(res, 404);
    if (req.method !== "POST") return reply(res, 405);

    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) return reply(res, 413);
    }

    let event;
    try {
      event = await verifyWebhook(secret, req.headers, body);
    } catch {
      return reply(res, 401); // unsigned, tampered with, or too old
    }

    // Delivery is at least once: the webhook-id is the event id.
    const id = String(req.headers["webhook-id"]);
    if (seen.has(id)) return reply(res, 204);
    seen.add(id);

    const ref = event?.data?.shortRef;
    if (!String(event?.type ?? "").endsWith("report.created.v1") || typeof ref !== "string") return reply(res, 204);

    const traceparent = childOf(event.traceparent);
    queue = queue.then(() => work(ref, traceparent)).catch((e) => log(`${ref}: ${e instanceof Error ? e.message : e}`));
    reply(res, 202); // accepted: worked on in the background, so the publisher is not kept waiting
  }

  return {
    handle,
    /** Resolves when every report received so far has been worked (for tests and shutdown). */
    idle: () => queue,
  };
}
