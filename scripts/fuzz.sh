#!/usr/bin/env bash
# The long fuzz run (CONTRIBUTING.md, "Fuzzing"): both structural sanitizers with a fresh seed and
# many more runs than `pnpm test` / `dotnet test` use, then the differential check that both servers
# give identical results on the same mutated files. The weekly fuzz workflow runs this.
#
# Usage: scripts/fuzz.sh [seconds-per-property]       (default 60)
#   EARFUL_FUZZ_SEED  to repeat a run (printed at the start); random otherwise
#   EARFUL_FUZZ_RUNS  TypeScript runs per property (default 200000; .NET does twice as many)
#
# A failure prints the input in base64: add it to packages/test-support/src/corpus.ts as a fuzz-*
# case, regenerate the golden files (EARFUL_UPDATE_GOLDEN=1) and fix both implementations.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

seconds="${1:-60}"
seed="${EARFUL_FUZZ_SEED:-$(( (RANDOM << 15) | RANDOM ))}"
runs="${EARFUL_FUZZ_RUNS:-200000}"
diff_file="$(mktemp -d)/fuzz-diff.jsonl"
echo "fuzz: seed $seed, $runs runs (TypeScript) / $((runs * 2)) (.NET), ${seconds}s per property"

echo "== TypeScript sanitizers"
EARFUL_FUZZ_SEED="$seed" EARFUL_FUZZ_RUNS="$runs" EARFUL_FUZZ_SECONDS="$seconds" \
  pnpm vitest run packages/core/test/sanitize.fuzz.test.ts packages/sharp/test/sharp.fuzz.test.ts

echo "== .NET sanitizer"
# A filtered run has fewer tests than the project's --minimum-expected-tests, so lower it for the run.
(cd dotnet && EARFUL_FUZZ_SEED="$seed" EARFUL_FUZZ_RUNS="$((runs * 2))" EARFUL_FUZZ_SECONDS="$seconds" \
  dotnet test --project tests/Earful.Tests -c Release \
  -p:TestingPlatformCommandLineArguments="--minimum-expected-tests 1" -- --filter-class "*StructuralSanitizerFuzzTests")

echo "== differential: TypeScript results replayed in .NET"
EARFUL_FUZZ_SEED="$seed" EARFUL_FUZZ_RUNS=20000 EARFUL_FUZZ_DIFF="$diff_file" \
  pnpm vitest run packages/core/test/sanitize.fuzz.test.ts
(cd dotnet && EARFUL_FUZZ_DIFF="$diff_file" dotnet test --project tests/Earful.Tests -c Release \
  -p:TestingPlatformCommandLineArguments="--minimum-expected-tests 1" -- --filter-class "*StructuralSanitizerFuzzTests")
rm -rf "$(dirname "$diff_file")"
echo "fuzz: seed $seed passed"
