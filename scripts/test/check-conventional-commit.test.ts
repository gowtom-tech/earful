import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { conventionalSubjectProblem, subjectOf, TYPES } from "../check-conventional-commit.mjs";

const ok = (message: string, opts?: { allowAutosquash?: boolean }) => conventionalSubjectProblem(message, opts) === null;
const script = new URL("../check-conventional-commit.mjs", import.meta.url).pathname;

describe("what Release Please can read", () => {
  it("accepts type: subject and type(scope): subject", () => {
    expect(ok("fix: stop the tab swallowing clicks\n")).toBe(true);
    expect(ok("feat(discord): mention a role\n\nbody\n")).toBe(true);
  });
  it("accepts the breaking change marker", () => expect(ok("feat(core)!: drop contract v0\n")).toBe(true));
  it("accepts every allowed type", () => expect(TYPES.every((type: string) => ok(`${type}: x y\n`))).toBe(true));
  it("accepts scopes with dots, slashes and dashes", () => expect(ok("chore(deps/azure-blob.v2): x\n")).toBe(true));
  it("accepts Release Please's own release commits", () => expect(ok("chore(release): earful 0.2.1\n")).toBe(true));
});

describe("what it cannot", () => {
  it.each([
    ["git's merge message", "Merge branch 'feat/x'\n"],
    ["a GitHub merge message", "Merge pull request #12 from org/branch\n"],
    ["git's revert message", 'Revert "feat: x"\n'],
    ["an unknown type", "feature: x\n"],
    ["a capitalised type", "Fix: x\n"],
    ["no space after the colon", "fix:x\n"],
    ["an empty description", "fix: \n"],
    ["a plain sentence", "update the widget\n"],
    ["an empty message", "\n# only comments\n"],
  ])("refuses %s", (_, message) => expect(ok(message)).toBe(false));
  it("names the subject in the problem", () => expect(conventionalSubjectProblem("update stuff\n") ?? "").toContain("update stuff"));
});

describe("the message on disk", () => {
  it("skips git's comment lines and leading blank lines", () => {
    expect(ok("# Please enter the commit message\nfix: x\n")).toBe(true);
    expect(ok("\n\nfix: x\n")).toBe(true);
    expect(subjectOf("# c\n\nfeat(a): b\nbody\n")).toBe("feat(a): b");
  });
  it("lets autosquash markers through at commit time only", () => {
    expect(ok("fixup! fix: x\n", { allowAutosquash: true })).toBe(true);
    expect(ok("fixup! fix: x\n", { allowAutosquash: false })).toBe(false);
  });
});

describe("--subject, for pull request titles", () => {
  const run = (title: string) => spawnSync(process.execPath, [script, "--subject", title], { encoding: "utf8" });
  it("passes a conventional title", () => expect(run("feat(widget): a modal form").status).toBe(0));
  it("fails any other title and says why", () => {
    const result = run("Add a modal form");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('"Add a modal form" is not');
  });
});
