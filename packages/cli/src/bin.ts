#!/usr/bin/env node
import fs from "node:fs";
import { run } from "./cli.js";

run(process.argv.slice(2), {
  env: process.env,
  fetch,
  stdout: console.log,
  stderr: console.error,
  writeFile: (p, b) => fs.promises.writeFile(p, b),
}).then((code) => {
  process.exitCode = code;
});
