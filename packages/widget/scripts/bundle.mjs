// The single-file build for a plain <script> tag: defines <feedback-relay> on load.
import { build } from "esbuild";

await build({
  entryPoints: [new URL("../src/auto.ts", import.meta.url).pathname],
  outfile: new URL("../dist/feedback-relay.js", import.meta.url).pathname,
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2020",
  conditions: ["source"],
  sourcemap: true,
  legalComments: "none",
});
