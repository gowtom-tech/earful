#!/usr/bin/env node
// node contract/suite/run.mjs --base-url http://localhost:5299 [--only "429"] [--skip "triage:"]
// Without a base URL (pnpm contract), it checks the TypeScript implementation through the Node
// contract host, as pnpm test does (every case; --only needs a base URL).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runSuite } from "./suite.mjs";

const { values } = parseArgs({ options: { "base-url": { type: "string" }, only: { type: "string" }, skip: { type: "string" } } });
const baseUrl = values["base-url"] ?? process.env.CONTRACT_BASE_URL;
if (!baseUrl) {
  const args = ["exec", "vitest", "run", "--project", "unit", "contract/test/node-host.test.ts"];
  const { status } = spawnSync("pnpm", args, { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: "inherit" });
  process.exit(status ?? 1);
}

const results = await runSuite(baseUrl, { only: values.only, skip: values.skip });
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : `\n      ${r.error}`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} contract cases passed against ${baseUrl}`);
process.exit(failed === 0 && results.length > 0 ? 0 : 1);
