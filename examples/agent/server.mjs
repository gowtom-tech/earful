#!/usr/bin/env node
// server.mjs — Earful example agent server
//
// To plug in your own model, replace the default `decide` below.
// For example, call an LLM or a rule engine and return `{ status, reason, resolution?, links? }`.
// See docs/agents.md for the full event flow.

import { createServer } from "node:http";
import { createAgent } from "./agent.mjs";

const secret = process.env.EARFUL_WEBHOOK_SECRET;
const triageUrl = process.env.EARFUL_URL;
const triageToken = process.env.EARFUL_TOKEN;
const port = process.env.PORT ? Number(process.env.PORT) : 8790;

const missing = [];
if (!secret) missing.push("EARFUL_WEBHOOK_SECRET");
if (!triageUrl) missing.push("EARFUL_URL");
if (!triageToken) missing.push("EARFUL_TOKEN");
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

/** Default decide: mark every report in_progress with a placeholder reason. */
async function decide() {
  return { status: "in_progress", reason: "Seen by the example agent; replace decide() in server.mjs with your own." };
}

const agent = createAgent({
  secret,
  triageUrl,
  triageToken,
  decide,
});

const server = createServer(agent.handle);
server.listen(port, "127.0.0.1", () => {
  console.log(`Example agent listening on 127.0.0.1:${port}`);
});
