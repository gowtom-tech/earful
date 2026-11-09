#!/usr/bin/env node
// Every commit subject, and every pull request title, is a Conventional Commit.
//
// The type is how Release Please picks each package's version bump (CONTRIBUTING.md, "Commits"): fix,
// perf, deps... patch; feat minor; `!` or a BREAKING CHANGE footer major (one level lower while a
// package is 0.x). A subject it cannot parse ("Merge branch 'x'", 'Revert "..."', "update stuff") is
// skipped silently, so the change it carries ships without a version or changelog entry saying so.
// The rules are the same as ChooseLocal's scripts/check-conventional-commit.mjs.
//
// Usage:
//   node scripts/check-conventional-commit.mjs <msg-file>       commit-msg hook: the commit being made
//   node scripts/check-conventional-commit.mjs --pre-push       pre-push hook: every commit being pushed
//   node scripts/check-conventional-commit.mjs --range <range>  every commit in a range (CI, by hand)
//   node scripts/check-conventional-commit.mjs --subject <text> one subject, e.g. a pull request title
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const TYPES = ["feat", "fix", "perf", "refactor", "docs", "style", "test", "build", "ci", "chore", "revert"];

// type, optional (scope), optional !, then ": " and a description. Release Please's parser accepts
// the same shape; anything else is "could not be parsed" in its log and ignored.
const CONVENTIONAL = new RegExp(`^(${TYPES.join("|")})(\\([a-z0-9][a-z0-9._/-]*\\))?!?: +\\S`);
const AUTOSQUASH = /^(fixup|squash|amend)! /;

/** The first line of a commit message that is neither blank nor a git comment. */
export function subjectOf(message) {
  return (
    message
      .split(/\r?\n/)
      .find((line) => line.trim() !== "" && !line.startsWith("#"))
      ?.trim() ?? ""
  );
}

/**
 * Why this message's subject is not a Conventional Commit, or null when it is. `allowAutosquash`
 * lets `fixup! ...` through at commit time; they must be squashed away before a push.
 */
export function conventionalSubjectProblem(message, { allowAutosquash = false } = {}) {
  const subject = subjectOf(message);
  if (subject === "") return "the message is empty";
  if (allowAutosquash && AUTOSQUASH.test(subject)) return null;
  if (CONVENTIONAL.test(subject)) return null;
  return `"${subject}" is not <type>(<scope>)?: <description>, with type one of ${TYPES.join(", ")}`;
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(`[conventional-commit] git ${args.join(" ")} failed; aborting.\n${result.stderr}`);
    process.exit(2);
  }
  return result.stdout;
}

const lines = (text) => text.split(/\r?\n/).filter(Boolean);

function report(problems) {
  if (problems.length === 0) return;
  process.stderr.write("\n[conventional-commit] Subjects Release Please cannot read:\n\n");
  for (const problem of problems) process.stderr.write(`  ${problem}\n`);
  process.stderr.write(
    "\nThe type picks the version bump: fix (and perf, deps, ...) = patch, feat = minor, `type!:` or a\n" +
      "`BREAKING CHANGE:` footer = major (one level lower while 0.x); `Release-As: x.y.z` forces one.\n" +
      "Reword with `git commit --amend` (or `git rebase -i` for older commits); a merge needs\n" +
      '`git merge --no-ff -m "feat(scope): ..."`. See CONTRIBUTING.md, "Commits".\n',
  );
  process.exit(1);
}

const checkCommits = (revListArgs) =>
  lines(git(["rev-list", ...revListArgs])).flatMap((sha) => {
    const problem = conventionalSubjectProblem(git(["log", "-1", "--format=%B", sha]));
    return problem ? [`${sha.slice(0, 10)}  ${problem}`] : [];
  });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, value] = process.argv.slice(2);
  if (mode === "--pre-push") {
    // git's pre-push contract: "<local ref> <local sha> <remote ref> <remote sha>" per ref on stdin.
    const zero = /^0+$/;
    const problems = [];
    for (const update of lines(readFileSync(0, "utf8"))) {
      const [, localSha, , remoteSha] = update.split(" ");
      if (!localSha || zero.test(localSha)) continue;
      const range = zero.test(remoteSha ?? "") ? [localSha, "--not", "--remotes"] : [`${remoteSha}..${localSha}`];
      problems.push(...checkCommits(range));
    }
    report(problems);
  } else if (mode === "--range") {
    report(checkCommits([value ?? "origin/main..HEAD"]));
  } else if (mode === "--subject") {
    const problem = conventionalSubjectProblem(value ?? "");
    report(problem ? [problem] : []);
  } else if (mode) {
    const problem = conventionalSubjectProblem(readFileSync(mode, "utf8"), { allowAutosquash: true });
    report(problem ? [problem] : []);
  } else {
    process.stderr.write(
      "usage: node scripts/check-conventional-commit.mjs <commit-msg-file> | --pre-push | --range <rev-range> | --subject <text>\n",
    );
    process.exit(2);
  }
}
