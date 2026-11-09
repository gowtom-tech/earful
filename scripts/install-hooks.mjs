#!/usr/bin/env node
// Points git at the hooks in .githooks (commit-msg and pre-push: Conventional Commit subjects). Run by
// the root package's `prepare` script on every `pnpm install`; idempotent.
//
// Skips when not in a git working tree (a tarball or Docker build), when CI is set (CI runs the
// checks itself), or when SKIP_HOOK_INSTALL=1. A core.hooksPath you set yourself is left alone.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const log = (msg) => process.stdout.write(`[install-hooks] ${msg}\n`);
const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });

if (process.env.SKIP_HOOK_INSTALL === "1") log("skipped: SKIP_HOOK_INSTALL=1");
else if (process.env.CI) log("skipped: CI runs the checks itself");
else if (git("rev-parse", "--git-dir").status !== 0) log("skipped: not a git working tree");
else {
  const current = git("config", "--get", "core.hooksPath").stdout.trim();
  if (current === ".githooks") log("hooks already installed (.githooks)");
  else if (current !== "") log(`skipped: core.hooksPath is already ${current}; add .githooks/* to it by hand`);
  else if (git("config", "core.hooksPath", ".githooks").status === 0) log("installed: core.hooksPath = .githooks");
  else {
    log("could not set core.hooksPath");
    process.exit(1);
  }
}
