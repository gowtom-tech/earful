#!/usr/bin/env node
// `pnpm check`: every gate CI runs, in one command, on this machine. The workflows run the same
// commands (.github/workflows); keep the two in step when you add a gate.
//
// Usage: pnpm check [--only a,b] [--skip a,b] [--list]
//   --skip services   everything that needs Docker services (adapters, dotnet-integration)
//   --skip slow       services, browser and the .NET contract suite
//
// The services for the adapter tests run as their own Compose project (earful-check, or
// $COMPOSE_PROJECT_NAME), started at the first step that needs them and removed at the end.
// Offline once dependencies, the Docker images and the tools below are cached; a gate whose tool is
// missing (Docker for actionlint, uv for zizmor and the docs site) is reported as SKIPPED, never as passed.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const project = process.env.COMPOSE_PROJECT_NAME || "earful-check";
const env = { ...process.env, COMPOSE_PROJECT_NAME: project };
const compose = ["docker", "compose", "-f", "docker-compose.test.yml"];
// The same image, by digest, as the zizmor workflow's actionlint job (tag 1.7.7).
const ACTIONLINT = "rhysd/actionlint@sha256:887a259a5a534f3c4f36cb02dca341673c6089431057242cdc931e9f133147e9";
const ZIZMOR = "zizmor@1.32.0";

const has = (cmd, args = ["--version"]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const sh = (command, opts = {}) => ({ command, ...opts });

let servicesUp = false;
function startServices() {
  if (servicesUp) return 0;
  servicesUp = true;
  const up = spawnSync(compose[0], [...compose.slice(1), "up", "-d", "postgres", "mongo", "mongo42", "azurite", "s3", "clamav"], {
    cwd: root,
    env,
    stdio: "inherit",
  });
  if (up.status !== 0) return up.status ?? 1;
  return spawnSync("bash", ["scripts/start-brokers.sh"], { cwd: root, env, stdio: "inherit" }).status ?? 1;
}

const gates = [
  { name: "lint", tags: [], steps: [sh("pnpm lint")] },
  { name: "duplication", tags: [], steps: [sh("pnpm quality")] },
  { name: "lockfile", tags: [], steps: [sh("pnpm dedupe --check --prefer-offline")] },
  {
    name: "commits",
    tags: [],
    steps: [sh("node scripts/check-conventional-commit.mjs --range origin/main..HEAD")],
    skip: () => (spawnSync("git", ["rev-parse", "-q", "--verify", "origin/main"], { cwd: root }).status !== 0 ? "no origin/main" : null),
  },
  { name: "typecheck", tags: [], steps: [sh("pnpm typecheck")] },
  { name: "test", tags: [], steps: [sh("pnpm test:coverage")] },
  { name: "build", tags: [], steps: [sh("pnpm build")] },
  { name: "packages", tags: [], steps: [sh("pnpm check:packages")] },
  { name: "api", tags: [], steps: [sh("pnpm api")] },
  { name: "size", tags: [], steps: [sh("pnpm size")] },
  {
    name: "adapters",
    tags: ["services", "slow"],
    steps: [
      sh("docker pull -q linuxserver/ffmpeg:7.1.1"),
      sh("pnpm test:adapters", { env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" } }),
    ],
    before: startServices,
  },
  { name: "browser", tags: ["slow"], steps: [sh("pnpm exec playwright test")] },
  {
    name: "dotnet",
    tags: [],
    steps: [
      sh("dotnet build Earful.slnx -c Release", { cwd: "dotnet" }),
      sh("dotnet format Earful.slnx --verify-no-changes --no-restore", { cwd: "dotnet" }),
      sh("pnpm test:dotnet:coverage"),
    ],
  },
  {
    name: "dotnet-pack",
    tags: [],
    steps: [sh("scripts/dotnet-baseline.sh"), sh("dotnet pack Earful.slnx -c Release -o ../.check/nuget", { cwd: "dotnet" })],
  },
  { name: "contract", tags: ["slow"], steps: [sh("./tests/run-contract.sh", { cwd: "dotnet" })] },
  {
    name: "dotnet-integration",
    tags: ["services", "slow"],
    steps: [sh("dotnet test --project tests/Earful.IntegrationTests -c Release", { cwd: "dotnet" })],
    before: startServices,
  },
  {
    name: "java",
    tags: [],
    steps: [sh("./gradlew --no-daemon build", { cwd: "java" })],
    skip: () => (has("java", ["-version"]) ? null : "no Java 21"),
  },
  {
    name: "java-integration",
    tags: ["services", "slow"],
    steps: [sh("./gradlew --no-daemon integrationTest", { cwd: "java" })],
    before: startServices,
    skip: () => (has("java", ["-version"]) ? null : "no Java 21"),
  },
  {
    name: "java-contract",
    tags: ["slow"],
    steps: [sh("./run-contract.sh", { cwd: "java" })],
    skip: () => (has("java", ["-version"]) ? null : "no Java 21"),
  },
  {
    name: "workflows",
    tags: [],
    steps: [
      sh(`docker run --rm -v "${root}:/repo" -w /repo ${ACTIONLINT} -no-color`),
      sh(`uvx ${ZIZMOR} --offline .github/workflows`, { env: { NO_COLOR: "1" } }),
    ],
    skip: () => (!has("docker", ["info"]) ? "Docker is not running (actionlint)" : !has("uvx") ? "uv is not installed (zizmor)" : null),
  },
  {
    name: "docs",
    tags: [],
    steps: [
      sh("node scripts/check-links.mjs"),
      sh("uvx --with-requirements docs/requirements.txt mkdocs build --strict --site-dir .check/site", {
        env: { NO_MKDOCS_2_WARNING: "1" },
      }),
    ],
    skip: () => (!has("uvx") ? "uv is not installed (mkdocs)" : null),
  },
];

const args = process.argv.slice(2);
const listOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? (args[i + 1] ?? "").split(",").filter(Boolean) : [];
};
if (args.includes("--list")) {
  for (const g of gates) process.stdout.write(`${g.name.padEnd(20)} ${g.steps.map((s) => s.command).join(" && ")}\n`);
  process.exit(0);
}
const only = listOf("--only");
const skip = listOf("--skip");
const unknown = [...only, ...skip].filter((n) => !gates.some((g) => g.name === n || g.tags.includes(n)));
if (unknown.length > 0) {
  process.stderr.write(`unknown gate(s): ${unknown.join(", ")} (see --list)\n`);
  process.exit(2);
}
const picked = (g) => (only.length === 0 || only.includes(g.name)) && !skip.includes(g.name) && !g.tags.some((t) => skip.includes(t));

const results = [];
try {
  for (const gate of gates) {
    if (!picked(gate)) {
      results.push([gate.name, "not run"]);
      continue;
    }
    const why = gate.skip?.();
    if (why) {
      results.push([gate.name, `SKIPPED: ${why}`]);
      continue;
    }
    process.stdout.write(`\n\x1b[1m==> ${gate.name}\x1b[0m\n`);
    const started = Date.now();
    let status = gate.before ? gate.before() : 0;
    for (const step of gate.steps) {
      if (status !== 0) break;
      process.stdout.write(`\x1b[2m$ ${step.command}\x1b[0m\n`);
      status =
        spawnSync("bash", ["-c", step.command], {
          cwd: resolve(root, step.cwd ?? "."),
          env: { ...env, ...step.env },
          stdio: "inherit",
        }).status ?? 1;
    }
    results.push([gate.name, `${status === 0 ? "ok" : "FAILED"} (${Math.round((Date.now() - started) / 1000)}s)`]);
  }
} finally {
  if (servicesUp && process.env.EARFUL_CHECK_KEEP_SERVICES !== "1") {
    spawnSync(compose[0], [...compose.slice(1), "down", "-v", "--remove-orphans"], { cwd: root, env, stdio: "inherit" });
  }
}

process.stdout.write("\n\x1b[1mSummary\x1b[0m\n");
for (const [name, result] of results) process.stdout.write(`  ${name.padEnd(20)} ${result}\n`);
const failed = results.filter(([, r]) => r.startsWith("FAILED"));
if (existsSync(resolve(root, ".check")) && failed.length === 0) {
  spawnSync("rm", ["-rf", resolve(root, ".check")]);
}
process.exit(failed.length > 0 ? 1 : 0);
