/**
 * Every published npm package needs a README that works on npmjs.com: it names the package, shows
 * how to install it, and links only with absolute URLs (npm shows the README outside the repository,
 * where relative links break).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const packages = readdirSync(join(root, "packages"))
  .map((name) => ({ name, dir: join(root, "packages", name) }))
  .filter(({ dir }) => existsSync(join(dir, "package.json")))
  .map((p) => ({ ...p, manifest: JSON.parse(readFileSync(join(p.dir, "package.json"), "utf8")) }))
  .filter((p) => !p.manifest.private);

/** The source of a package export, with the modules it re-exports with `export *` appended. */
function exportedSource(pkg: (typeof packages)[number] | undefined, subpath: string): string {
  const entry = pkg?.manifest.exports?.[subpath]?.source;
  if (!pkg || typeof entry !== "string") return "";
  const read = (file: string): string => {
    const text = readFileSync(file, "utf8");
    const starred = [...text.matchAll(/export \* from "(\.[^"]+)\.js"/g)].map((m) => read(join(dirname(file), `${m[1]}.ts`)));
    return [text, ...starred].join("\n");
  };
  return read(join(pkg.dir, entry));
}

/** Every name in an example's `import { ... } from "<pkg><subpath>"` is exported there. */
function expectExported(pkg: string, subpath: string, names: string) {
  const target = packages.find((p) => p.manifest.name === pkg);
  expect(target, `${pkg} is not a package here`).toBeDefined();
  const source = exportedSource(target, `.${subpath}`);
  expect(source, `${pkg}${subpath} is not an export`).not.toBe("");
  const imported = names.split(",").map(
    (raw) =>
      raw
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0],
  );
  for (const name of imported.filter(Boolean)) {
    expect(source, `${pkg}${subpath} does not export ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
  }
}

const REPO = "https://github.com/gowtom-tech/earful/blob/main/";

describe("package READMEs", () => {
  it("finds the published packages", () => {
    expect(packages.length).toBeGreaterThan(10);
  });

  for (const pkg of packages) {
    describe(pkg.manifest.name, () => {
      const file = join(pkg.dir, "README.md");
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";

      it("has a README.md", () => {
        expect(existsSync(file), `${pkg.name}/README.md is missing`).toBe(true);
      });

      it("starts with the package name as its title", () => {
        expect(text.split("\n")[0]).toBe(`# ${pkg.manifest.name}`);
      });

      it("shows how to install it", () => {
        const install = text.match(/```sh\n(npm install [^\n]+)\n```/);
        expect(install, "a ```sh block with an `npm install` line").not.toBeNull();
        expect(install?.[1].split(/\s+/)).toContain(pkg.manifest.name);
      });

      it("says what it is in more than a line", () => {
        const prose = text.replace(/```[\s\S]*?```/g, "").replace(/^#.*$/gm, "");
        expect(prose.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(40);
      });

      it("imports in its examples only what the packages export", () => {
        for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+"(@earful-dev\/[a-z-]+)(\/[a-z-]+)?"/g)) {
          expectExported(m[2] ?? "", m[3] ?? "", m[1] ?? "");
        }
      });

      it("links only with absolute URLs, to this repository on main for its own files", () => {
        const targets = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
        for (const target of targets) {
          expect(target, `relative link ${target}`).toMatch(/^(https:\/\/|mailto:|#)/);
          if (target.startsWith("https://github.com/gowtom-tech/earful/")) {
            expect(target.startsWith(REPO) || target.startsWith("https://github.com/gowtom-tech/earful/tree/main/"), target).toBe(true);
          }
        }
      });
    });
  }
});
