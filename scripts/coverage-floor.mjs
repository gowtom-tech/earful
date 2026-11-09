#!/usr/bin/env node
// Fails when .NET test coverage falls below its floor. Reads the Cobertura report that
// `dotnet test --coverage --coverage-output-format cobertura` writes (Microsoft.Testing.Extensions.
// CodeCoverage) and compares the line and branch rates, in total and per assembly, with
// dotnet/coverage-floor.json. Vitest enforces the TypeScript floors itself (vitest.config.ts).
//
// Usage: node scripts/coverage-floor.mjs <cobertura.xml> [floor.json]
import { readFileSync } from "node:fs";

const [report, floorFile = new URL("../dotnet/coverage-floor.json", import.meta.url)] = process.argv.slice(2);
if (!report) {
  process.stderr.write("usage: node scripts/coverage-floor.mjs <cobertura.xml> [floor.json]\n");
  process.exit(2);
}
const xml = readFileSync(report, "utf8");
const floors = JSON.parse(readFileSync(floorFile, "utf8"));
const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));

const measured = {};
const root = attrs(xml.match(/<coverage\b[^>]*>/)[0]);
measured.total = { lines: 100 * Number(root["line-rate"]), branches: 100 * Number(root["branch-rate"]) };
for (const [tag] of xml.matchAll(/<package\b[^>]*>/g)) {
  const a = attrs(tag);
  measured[a.name] = { lines: 100 * Number(a["line-rate"]), branches: 100 * Number(a["branch-rate"]) };
}

const problems = [];
for (const [scope, floor] of Object.entries(floors)) {
  if (scope.startsWith("$")) continue;
  const got = measured[scope];
  if (!got) {
    problems.push(`${scope}: not in the coverage report`);
    continue;
  }
  for (const metric of ["lines", "branches"]) {
    if (floor[metric] === undefined) continue;
    const ok = got[metric] >= floor[metric];
    process.stdout.write(`${ok ? "ok  " : "LOW "} ${scope} ${metric} ${got[metric].toFixed(1)}% (floor ${floor[metric]}%)\n`);
    if (!ok) problems.push(`${scope} ${metric} coverage ${got[metric].toFixed(1)}% is below its floor of ${floor[metric]}%`);
  }
}
if (problems.length > 0) {
  process.stderr.write(
    `\n${problems.join("\n")}\n\nAdd tests, or lower the floor in dotnet/coverage-floor.json with a reason in the commit.\n`,
  );
  process.exit(1);
}
