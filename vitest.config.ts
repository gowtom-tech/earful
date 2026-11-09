import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Tests run against each package's TypeScript source, not its build: every `@earful/*`
 * import is resolved through the package's "source" export condition.
 */
function sourceAliases() {
  const aliases: { find: string; replacement: string }[] = [];
  for (const dir of readdirSync("packages")) {
    const pkg = JSON.parse(readFileSync(join("packages", dir, "package.json"), "utf8"));
    for (const [subpath, target] of Object.entries<Record<string, string>>(pkg.exports ?? {})) {
      if (!target.source) continue;
      aliases.push({
        find: subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`,
        replacement: resolve("packages", dir, target.source),
      });
    }
  }
  // Longest first, so "@earful/core/rules" wins over "@earful/core".
  return aliases.sort((a, b) => b.find.length - a.find.length);
}

export default defineConfig({
  resolve: { alias: sourceAliases() },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: ["packages/*/test/**/*.test.ts", "contract/test/**/*.test.ts", "scripts/test/**/*.test.ts"],
          exclude: ["**/*.integration.test.ts", "packages/widget/**", "packages/react/**"],
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          environment: "happy-dom",
          include: ["packages/widget/test/**/*.test.ts", "packages/react/test/**/*.test.tsx"],
          exclude: ["**/*.server.test.*"],
        },
      },
      {
        extends: true,
        test: {
          // Server rendering (Next.js, Remix...): no DOM at all.
          name: "server",
          environment: "node",
          include: ["packages/widget/test/**/*.server.test.ts", "packages/react/test/**/*.server.test.tsx"],
        },
      },
      {
        extends: true,
        test: {
          name: "adapters",
          environment: "node",
          include: ["packages/*/test/**/*.integration.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
