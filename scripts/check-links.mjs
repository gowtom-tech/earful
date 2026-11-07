#!/usr/bin/env node
// Checks that every relative link in the repository's Markdown resolves: the file or directory exists,
// and a #fragment names a heading in the target (GitHub's slug rules). External URLs are not fetched.
// Usage: node scripts/check-links.mjs   (exit 1 and a list of broken links if any)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.md"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((f) => f && !f.includes("node_modules/") && existsSync(join(root, f)));

/** Markdown with fenced code blocks and inline code removed, so examples are not checked. */
function prose(text) {
  return text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "");
}

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, duplicates numbered. */
function anchors(markdown) {
  const seen = new Map();
  const result = new Set();
  for (const [, heading] of prose(markdown).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    result.add(n === 0 ? base : `${base}-${n}`);
  }
  return result;
}

const anchorCache = new Map();
function anchorsOf(path) {
  if (!anchorCache.has(path)) anchorCache.set(path, anchors(readFileSync(path, "utf8")));
  return anchorCache.get(path);
}

const broken = [];
for (const file of files) {
  const abs = join(root, file);
  const text = prose(readFileSync(abs, "utf8"));
  const targets = [...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]);
  for (const target of targets) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // https:, mailto:, ...
    const [pathPart, fragment] = target.split("#");
    const dest = pathPart ? resolve(dirname(abs), decodeURIComponent(pathPart)) : abs;
    if (!existsSync(dest)) {
      broken.push(`${file}: ${target} (no such file)`);
      continue;
    }
    if (fragment && dest.endsWith(".md") && statSync(dest).isFile() && !anchorsOf(dest).has(fragment.toLowerCase())) {
      broken.push(`${file}: ${target} (no heading #${fragment} in ${relative(root, dest)})`);
    }
  }
}

if (broken.length > 0) {
  console.error(`Broken links:\n  ${broken.join("\n  ")}`);
  process.exit(1);
}
console.log(`Links OK in ${files.length} Markdown files.`);
