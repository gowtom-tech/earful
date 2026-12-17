import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Tests run against each package's TypeScript source, not its build: every `@earful-dev/*`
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
  // Longest first, so "@earful-dev/core/rules" wins over "@earful-dev/core".
  return aliases.sort((a, b) => b.find.length - a.find.length);
}

export default defineConfig({
  resolve: { alias: sourceAliases() },
  test: {
    // `pnpm test:coverage`: the unit, dom and server projects (what CI's test job runs). Adapter code
    // is mostly exercised by the adapter tests against real services, so its share here is lower.
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**"],
      exclude: ["packages/test-support/**"],
      reporter: ["text-summary", "json-summary", "lcov"],
      reportsDirectory: "coverage/ts",
      // Floors just under the coverage on 2026-11-09 (lines 87.5%, statements 85.3%, functions 74%,
      // branches 79.4%; core 97.6/95.9/93.8/92.6; widget 88.7/84.9/83.6/73.1), so it cannot drop
      // unnoticed. Raise them when coverage rises; lower one only with a reason in the commit.
      // The store adapters (postgres, mongodb, s3, azure-blob) count as 0 here: only the adapter
      // tests, against real services, reach them.
      thresholds: {
        lines: 87,
        statements: 84.5,
        functions: 73.5,
        branches: 79,
        "packages/core/src/**": { lines: 97, statements: 95.5, functions: 93, branches: 92 },
        "packages/widget/src/**": { lines: 88, statements: 84.5, functions: 83, branches: 72.5 },
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: [
            "packages/*/test/**/*.test.ts",
            "contract/test/**/*.test.ts",
            "scripts/test/**/*.test.ts",
            "examples/*/test/**/*.test.ts",
          ],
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
