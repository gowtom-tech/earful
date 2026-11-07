#!/usr/bin/env node
// node contract/suite/run.mjs --base-url http://localhost:5299 [--only "429"]
import { parseArgs } from "node:util";
import { runSuite } from "./suite.mjs";

const { values } = parseArgs({ options: { "base-url": { type: "string" }, only: { type: "string" } } });
const baseUrl = values["base-url"] ?? process.env.CONTRACT_BASE_URL;
if (!baseUrl) {
  console.error("usage: run.mjs --base-url http://host:port");
  process.exit(2);
}

const results = await runSuite(baseUrl, { only: values.only });
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : `\n      ${r.error}`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} contract cases passed against ${baseUrl}`);
process.exit(failed === 0 && results.length > 0 ? 0 : 1);
