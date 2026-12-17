#!/usr/bin/env node
// Public API reports for the npm packages, so a change to what a package exports shows up in review.
//
// API Extractor reads each export's built type declarations (dist/*.d.ts, so `pnpm build` first)
// and writes packages/<name>/api/<entry>.api.md: every exported name with its signature. The reports
// are committed; this fails when one no longer matches the code, which means the public API changed.
// If that is intended, regenerate them with --update and commit them with the change, so the
// reviewer sees the API diff (and the commit type matches it: a removal or incompatible change is
// breaking, see docs/versioning.md).
//
// Usage: node scripts/api-report.mjs [--update] [package-dir-name...]
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Extractor, ExtractorConfig } from "@microsoft/api-extractor";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const update = args.includes("--update");
const only = args.filter((a) => !a.startsWith("--"));
const temp = mkdtempSync(join(tmpdir(), "earful-api-"));
const problems = [];

const entryName = (subpath) => (subpath === "." ? "index" : subpath.slice(2).replace(/[/.]/g, "-"));

try {
  for (const name of readdirSync(join(root, "packages"))) {
    const dir = join(root, "packages", name);
    if (!existsSync(join(dir, "package.json")) || (only.length > 0 && !only.includes(name))) continue;
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (manifest.private) continue;
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      if (typeof target !== "object" || !target.types) continue;
      const entry = join(dir, target.types);
      if (!existsSync(entry)) {
        problems.push(`${manifest.name}: ${target.types} is missing; run pnpm build first`);
        continue;
      }
      mkdirSync(join(dir, "api"), { recursive: true });
      const config = ExtractorConfig.prepare({
        configObject: {
          projectFolder: dir,
          newlineKind: "lf",
          mainEntryPointFilePath: entry,
          // The declarations as a consumer resolves them: the built @earful-dev/* packages, not the
          // "source" condition the workspace builds with.
          compiler: {
            overrideTsconfig: {
              compilerOptions: {
                target: "ES2022",
                module: "NodeNext",
                moduleResolution: "NodeNext",
                lib: ["ES2023", "DOM", "DOM.Iterable"],
                strict: true,
                skipLibCheck: true,
                types: ["node"],
                jsx: "react-jsx",
              },
              files: [entry],
            },
          },
          apiReport: {
            enabled: true,
            reportFileName: entryName(subpath),
            reportFolder: join(dir, "api"),
            reportTempFolder: temp,
          },
          docModel: { enabled: false },
          dtsRollup: { enabled: false },
          tsdocMetadata: { enabled: false },
          messages: {
            compilerMessageReporting: { default: { logLevel: "error" } },
            // Earful does not use release tags (@public, @beta); stability is in docs/versioning.md
            // and @experimental. Anything else API Extractor notices goes into the report.
            extractorMessageReporting: {
              default: { logLevel: "none", addToApiReportFile: true },
              "ae-missing-release-tag": { logLevel: "none", addToApiReportFile: false },
              "ae-undocumented": { logLevel: "none", addToApiReportFile: false },
            },
            tsdocMessageReporting: { default: { logLevel: "none" } },
          },
        },
        configObjectFullPath: undefined,
        packageJsonFullPath: join(dir, "package.json"),
      });
      const result = Extractor.invoke(config, {
        localBuild: update,
        messageCallback: (message) => {
          message.handled = true;
        },
      });
      const report = `packages/${name}/api/${entryName(subpath)}.api.md`;
      if (!update && result.apiReportChanged) {
        problems.push(`${report} does not match ${manifest.name}${subpath.slice(1)}: its public API changed`);
      } else if (result.errorCount > 0) {
        problems.push(`${manifest.name}${subpath.slice(1)}: API Extractor failed (${result.errorCount} errors)`);
      } else {
        process.stdout.write(`${update && result.apiReportChanged ? "updated" : "ok     "} ${report}\n`);
      }
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

if (problems.length > 0) {
  process.stderr.write(`\n${problems.join("\n")}\n`);
  if (!update) process.stderr.write("\nIf the change is intended: pnpm api:update, and commit the reports with it.\n");
  process.exit(1);
}
