#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import readline from "node:readline";
import { run } from "./cli.js";
import { serveMcp } from "./mcp.js";
import { startUiServer } from "./ui.js";

if (process.argv[2] === "mcp") {
  // stdout is the protocol: nothing else may be written to it.
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  serveMcp({
    env: process.env,
    fetch,
    lines: readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY }),
    write: (line) => void process.stdout.write(`${line}\n`),
    writeFile: (p, b) => fs.promises.writeFile(p, b),
    tmpdir: os.tmpdir(),
    version: pkg.version,
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else if (process.argv[2] === "ui") {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  startUiServer(process.argv.slice(3), { env: process.env, fetch, version: pkg.version }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  run(process.argv.slice(2), {
    env: process.env,
    fetch,
    stdout: console.log,
    stderr: console.error,
    writeFile: (p, b) => fs.promises.writeFile(p, b),
  }).then((code) => {
    process.exitCode = code;
  });
}
