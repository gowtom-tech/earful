#!/usr/bin/env node
// Fails when code is copied inside one bounded context: a clone (70+ tokens, also with names
// changed) whose two copies are in the same package (packages/<name>), .NET project
// (dotnet/src/<Project>), Java module (java/<module>) or tool folder, and that
// quality/duplication-baseline.json does not already list. TypeScript, JavaScript, C# and Java.
//
// Copies in two different contexts are reported but never fail: separate packages, adapters and
// languages keep their own code on purpose, so that each can change, ship and be understood on its
// own. Inside one context a copy is a missing function. The baseline lists the in-context clones
// that were there when the gate came in and the few kept on purpose, each with its reason; it may
// shrink freely and grows only with --accept.
//
// Usage:
//   node scripts/check-duplication.mjs                 check (pnpm quality, the hooks and CI run this)
//   node scripts/check-duplication.mjs --update        shrink the baseline to what is left
//   node scripts/check-duplication.mjs --accept "why"  also accept the current new clones, with a reason
//   node scripts/check-duplication.mjs --verbose       also list the clones across contexts
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(root, "quality", "duplication-baseline.json");
const PATHS = ["packages", "dotnet/src", "java", "contract/suite", "scripts", "examples"];
const IGNORE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/bin/**",
  "**/obj/**",
  "**/build/**",
  "**/.gradle/**",
  "**/test/**",
  "**/tests/**",
  "**/*.test.*",
];

/** The clones jscpd finds now, as { pair, lines, where } with paths relative to the repository. */
export function findClones() {
  const out = mkdtempSync(join(tmpdir(), "earful-jscpd-"));
  try {
    const paths = PATHS.filter((p) => existsSync(join(root, p)));
    const bin = join(root, "node_modules", ".bin", "jscpd");
    const run = spawnSync(
      bin,
      [
        "--silent",
        "--absolute",
        "--min-tokens",
        "70",
        "--ignore-identifiers=consistent",
        // Import and using lines: two files importing the same names are not copied code.
        "--ignore-pattern",
        "import\\s[^;]+;,using\\s[\\w.]+;",
        "--format",
        "typescript,javascript,tsx,csharp,java",
        "--reporters",
        "json",
        "--output",
        out,
        "--ignore",
        IGNORE.join(","),
        ...paths,
      ],
      { cwd: root, encoding: "utf8" },
    );
    if (run.error) {
      // ENOENT: node_modules is older than the jscpd dependency, or missing (a fresh worktree).
      throw new Error(`jscpd could not run (${run.error.message}): run \`pnpm install\` first`);
    }
    if (run.status !== 0 || !existsSync(join(out, "jscpd-report.json"))) {
      throw new Error(`jscpd failed (${run.status}): ${run.stderr || run.stdout}`);
    }
    const report = JSON.parse(readFileSync(join(out, "jscpd-report.json"), "utf8"));
    return report.duplicates.map((d) => {
      const a = relative(root, resolve(root, d.firstFile.name));
      const b = relative(root, resolve(root, d.secondFile.name));
      const [first, second] = [`${a}:${d.firstFile.start}`, `${b}:${d.secondFile.start}`].sort();
      return { pair: [a, b].sort().join(" <-> "), lines: d.lines, where: `${first} <-> ${second}` };
    });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/**
 * The bounded context a file belongs to: its npm package, .NET project, Java module, or top folder
 * (scripts, examples, contract).
 */
export function contextOf(path) {
  const parts = path.split("/");
  if (parts[0] === "packages" || parts[0] === "java" || parts[0] === "examples") return parts.slice(0, 2).join("/");
  if (parts[0] === "dotnet" && parts[1] === "src") return parts.slice(0, 3).join("/");
  return parts[0];
}

/** Whether both copies of a clone are in one bounded context. */
export function inOneContext(clone) {
  const [a, b] = clone.pair.split(" <-> ");
  return contextOf(a) === contextOf(b);
}

/** Clones per file pair. */
export function countByPair(clones) {
  const counts = {};
  for (const c of clones) counts[c.pair] = (counts[c.pair] ?? 0) + 1;
  return counts;
}

/**
 * Compares the clones found with the baseline: `added` are clones in pairs over their baseline count,
 * `shrinkable` the pairs now under it.
 */
export function compare(found, baseline) {
  const clones = found.filter(inOneContext);
  const counts = countByPair(clones);
  const allowed = (pair) => baseline[pair]?.count ?? 0;
  const added = clones.filter((c) => counts[c.pair] > allowed(c.pair));
  const shrinkable = Object.keys(baseline).filter((pair) => (counts[pair] ?? 0) < allowed(pair));
  return { added, shrinkable, counts, across: found.filter((c) => !inOneContext(c)) };
}

/** The baseline after an update: every pair lowered to what is left, and with a reason, the new ones accepted. */
export function updatedBaseline(baseline, counts, reason) {
  const next = {};
  for (const [pair, count] of Object.entries(counts).sort()) {
    const old = baseline[pair];
    if (reason && count > (old?.count ?? 0)) next[pair] = { count, because: old ? `${old.because}; ${reason}` : reason };
    else if (old) next[pair] = { count: Math.min(count, old.count), because: old.because };
  }
  return next;
}

function report({ added, shrinkable, counts, across }, verbose) {
  if (across.length > 0) {
    console.log(
      `duplication: ${across.length} clone(s) across bounded contexts, kept apart on purpose${verbose ? ":" : " (--verbose lists them)"}`,
    );
    if (verbose) for (const c of across) console.log(`  ${c.lines} lines  ${c.where}`);
  }
  for (const pair of shrinkable)
    console.log(`fewer clones now in ${pair}: run node scripts/check-duplication.mjs --update to lower the baseline`);
  if (added.length === 0) {
    console.log(`duplication: no new clones inside a bounded context (${Object.keys(counts).length} known file pair(s))`);
    return 0;
  }
  console.error(`duplication: ${added.length} new clone(s) of 70+ tokens:`);
  for (const c of added) console.error(`  ${c.lines} lines  ${c.where}`);
  console.error(
    "Both copies are in one package, project or module: extract the shared code into one function there and call\n" +
      'it from both places. If they must stay apart, run: node scripts/check-duplication.mjs --accept "<why>"',
  );
  return 1;
}

function main(args) {
  const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")).pairs : {};
  const clones = findClones();
  const result = compare(clones, baseline);
  const acceptAt = args.indexOf("--accept");
  const reason = acceptAt >= 0 ? args[acceptAt + 1] : undefined;
  if (acceptAt >= 0 && (!reason || reason.startsWith("--"))) {
    console.error("--accept needs a reason: why must these copies stay apart?");
    return 2;
  }
  if (!args.includes("--update") && !reason) return report(result, args.includes("--verbose"));
  const next = updatedBaseline(baseline, result.counts, reason);
  const header = "Clones kept on purpose or not yet removed (scripts/check-duplication.mjs). Shrink freely; grow only with a reason.";
  writeFileSync(BASELINE, `${JSON.stringify({ $comment: header, pairs: next }, null, 2)}\n`);
  console.log(`duplication baseline: ${Object.keys(next).length} file pair(s) written to ${relative(root, BASELINE)}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
