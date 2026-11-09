#!/usr/bin/env node
// What the next release would be, computed by Release Please itself from the local git history,
// without touching GitHub (no token, no network).
//
// Release Please's own LocalGitHub reads commits, files and tags from this clone; only pull requests
// and GitHub Releases come from the API, and those are stubbed as empty here. So the result depends
// on what is in the local repository: the release tags (core-v0.2.1, dotnet-v0.2.1, ...) and the
// commits on the branch. It is exactly the release pull request `scripts/release.sh pr` would open
// from that branch, as long as GitHub has the same tags.
//
// Usage:
//   node scripts/release-dry-run.mjs [--branch <ref>] [--diff] [--quiet]
//     --branch  the branch to release from (default: the current one)
//     --diff    also print the change the release pull request would make to every file
//     --quiet   hide Release Please's log
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { Manifest, setLogger } = require("release-please");
const { LocalGitHub } = require("release-please/build/src/local-github.js");

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const branch = option("--branch") ?? git("rev-parse", "--abbrev-ref", "HEAD");
if (branch === "HEAD") {
  console.error("release-dry-run: detached HEAD; pass --branch <ref>");
  process.exit(2);
}

const quiet = { error: console.error, warn: () => {}, info: () => {}, debug: () => {}, trace: () => {} };
const verbose = {
  error: console.error,
  warn: (...m) => console.error("  warn:", ...m),
  info: (...m) => console.error("  info:", ...m),
  debug: () => {},
  trace: () => {},
};
const logger = flag("--quiet") ? quiet : verbose;
setLogger(logger);

// Nothing on GitHub: no releases (the tag fallback finds them in this clone) and no pull requests.
const offlineApi = {
  async *releaseIterator() {},
  async *pullRequestIterator() {},
};
const repository = { owner: "gowtom-tech", repo: "earful", defaultBranch: branch };
const github = new LocalGitHub(repository, offlineApi, root, { logger });

const manifest = await Manifest.fromManifest(github, branch, "release-please-config.json", ".release-please-manifest.json");
const pullRequests = await manifest.buildPullRequests();

if (pullRequests.length === 0) {
  console.log(`No release: nothing user-facing changed on ${branch} since the last release of any package.`);
  process.exit(0);
}

for (const pr of pullRequests) {
  console.log(`\n=== Release pull request "${pr.title.toString()}" (branch ${pr.headRefName}) ===\n`);
  const versions = JSON.parse(git("show", `${branch}:.release-please-manifest.json`));
  const config = JSON.parse(git("show", `${branch}:release-please-config.json`));
  const pathOf = Object.fromEntries(Object.entries(config.packages).map(([path, c]) => [c.component, path]));
  console.log("Next versions:");
  for (const release of pr.body.releaseData) {
    const path = pathOf[release.component];
    console.log(`  ${release.component.padEnd(12)} ${versions[path]} -> ${release.version}`);
  }
  console.log("\nChangelog entries:\n");
  for (const release of pr.body.releaseData) console.log(`--- ${release.component}\n${release.notes.trim()}\n`);

  if (flag("--diff")) {
    const work = mkdtempSync(join(tmpdir(), "earful-release-"));
    try {
      for (const update of pr.updates) {
        let before = "";
        try {
          before = git("show", `${branch}:${update.path}`);
          before += "\n";
        } catch {
          if (!update.createIfMissing) continue;
        }
        const after = update.updater.updateContent(before || undefined, logger);
        if (after === before) continue;
        const a = join(work, "a", update.path);
        const b = join(work, "b", update.path);
        mkdirSync(dirname(a), { recursive: true });
        mkdirSync(dirname(b), { recursive: true });
        writeFileSync(a, before);
        writeFileSync(b, after);
        const diff = spawnSync("git", ["diff", "--no-index", "--no-color", "--", a, b], { encoding: "utf8" }).stdout;
        console.log(diff.replaceAll(`${work}/a/`, "/").replaceAll(`${work}/b/`, "/"));
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}
