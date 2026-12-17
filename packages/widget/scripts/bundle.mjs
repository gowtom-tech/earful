// The single-file build for a plain <script> tag: defines <earful-feedback> on load.
import { writeFileSync } from "node:fs";
import { build } from "esbuild";

await build({
  entryPoints: [new URL("../src/auto.ts", import.meta.url).pathname],
  outfile: new URL("../dist/earful.js", import.meta.url).pathname,
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2020",
  conditions: ["source"],
  sourcemap: true,
  legalComments: "none",
});

// The script exports nothing; importing it only defines the element. Declaring that lets TypeScript
// resolve `import "@earful-dev/widget/earful.js"` (noUncheckedSideEffectImports) and bundlers type it.
writeFileSync(
  new URL("../dist/earful.d.ts", import.meta.url),
  "// Side-effect only: defines <earful-feedback>. See ./auto.d.ts.\nexport {};\n",
);
