#!/usr/bin/env node
// Checks every publishable npm package as it would be published: packs it (`pnpm pack`, so
// `workspace:` ranges become real ones) and then, on the tarball,
//
//   1. publint --strict: package.json fields, exports and files agree with what is in the tarball;
//   2. @arethetypeswrong/cli (profile esm-only, the packages are ESM): every export's types resolve
//      for node16+ and bundlers, and describe the JavaScript they sit next to;
//   3. imports: every bare import in the shipped JavaScript is a Node built-in, the package itself,
//      or a declared dependency or peer dependency (a dev-only dependency would break installs);
//   4. smoke: installs all the tarballs side by side in a temporary directory, with the peer
//      dependencies taken from this workspace, and imports every export in plain Node.
//
// Needs `pnpm build` first. Offline. Usage: node scripts/check-packages.mjs [package-dir-name...]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const only = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), "earful-packages-"));
const failures = [];
const fail = (pkg, check, detail) => failures.push(`${pkg} ${check}: ${detail.trim()}`);
const bin = (name) => join(root, "node_modules", ".bin", name);

const packages = readdirSync(join(root, "packages"))
  .map((dir) => ({ dir: join(root, "packages", dir), name: dir }))
  .filter(({ dir }) => existsSync(join(dir, "package.json")))
  .map((p) => ({ ...p, manifest: JSON.parse(readFileSync(join(p.dir, "package.json"), "utf8")) }))
  .filter((p) => !p.manifest.private && (only.length === 0 || only.includes(p.name)));

const filesUnder = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));

/** Finds an installed package's directory from a workspace package, as Node would. */
function installedDir(fromDir, name) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir === dirname(dir)) return null;
  }
}

const install = join(work, "install");
mkdirSync(join(install, "node_modules", "@earful-dev"), { recursive: true });

try {
  for (const pkg of packages) {
    const { name } = pkg.manifest;
    const tgz = execFileSync("pnpm", ["pack", "--pack-destination", work], { cwd: pkg.dir, encoding: "utf8" }).trim().split("\n").at(-1);
    process.stdout.write(`${name}: packed ${tgz.slice(work.length + 1)}\n`);

    const publint = spawnSync(bin("publint"), [tgz, "--strict"], { encoding: "utf8" });
    if (publint.status !== 0) fail(name, "publint", publint.stdout + publint.stderr);

    const attw = spawnSync(bin("attw"), [tgz, "--profile", "esm-only", "--format", "table-flipped"], { encoding: "utf8" });
    if (attw.status !== 0) fail(name, "attw", attw.stdout + attw.stderr);

    const target = join(install, "node_modules", name);
    mkdirSync(target, { recursive: true });
    execFileSync("tar", ["xzf", tgz, "-C", target, "--strip-components=1"]);
    const shipped = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));

    // 3. Bare imports in the shipped JavaScript against the published manifest.
    const declared = new Set([
      name,
      ...Object.keys(shipped.dependencies ?? {}),
      ...Object.keys(shipped.peerDependencies ?? {}),
      ...Object.keys(shipped.optionalDependencies ?? {}),
    ]);
    const builtins = new Set(builtinModules);
    for (const file of filesUnder(target).filter((f) => f.endsWith(".js"))) {
      // Comments may show imports (usage examples); only code counts.
      const source = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const [, spec] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"'./][^"']*)["']/g)) {
        if (spec.startsWith("node:") || builtins.has(spec)) continue;
        const bare = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
        if (!declared.has(bare)) fail(name, "imports", `${file.slice(target.length + 1)} imports "${spec}", not a dependency`);
      }
    }
    for (const range of Object.values({ ...shipped.dependencies, ...shipped.peerDependencies })) {
      if (String(range).startsWith("workspace:")) fail(name, "manifest", `a workspace: range was published: ${range}`);
    }

    // Peer and runtime dependencies other than Earful's own come from this workspace's install.
    for (const dep of Object.keys({ ...shipped.dependencies, ...shipped.peerDependencies })) {
      if (dep.startsWith("@earful-dev/")) continue;
      const link = join(install, "node_modules", dep);
      if (existsSync(link)) continue;
      const from = installedDir(pkg.dir, dep);
      if (!from) {
        fail(name, "smoke", `${dep} is not installed in the workspace, so the package cannot be imported`);
        continue;
      }
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(from, link, statSync(from).isDirectory() ? "dir" : "file");
    }
  }

  // 4. Import every export of every package from the installed tarballs, in plain Node.
  for (const pkg of packages) {
    const { name, exports } = pkg.manifest;
    for (const subpath of Object.keys(exports ?? { ".": {} })) {
      const specifier = subpath === "." ? name : `${name}/${subpath.slice(2)}`;
      const smoke = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(specifier)});`], {
        cwd: install,
        encoding: "utf8",
      });
      if (smoke.status !== 0) fail(name, "smoke", `import("${specifier}") failed:\n${smoke.stderr.split("\n").slice(0, 6).join("\n")}`);
      else process.stdout.write(`  import("${specifier}") ok\n`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  process.stderr.write(`\n${failures.length} package problem(s):\n\n${failures.join("\n\n")}\n`);
  process.exit(1);
}
process.stdout.write(`\n${packages.length} packages: publint, attw, imports and smoke all pass\n`);
