# Contributing

Thanks for helping. Small, focused changes with tests are the easiest to review and land.

## Before you start

- **Questions and ideas** go to [Discussions](https://github.com/gowtom-tech/earful/discussions);
  bugs and agreed work go to issues. Security problems go to [SECURITY.md](SECURITY.md), never to
  either.
- **Looking for something to do?** Issues labelled
  [`good first issue`](https://github.com/gowtom-tech/earful/labels/good%20first%20issue) are small
  and well described; [`help wanted`](https://github.com/gowtom-tech/earful/labels/help%20wanted)
  ones are bigger. Say in the issue that you are taking it, so two people do not.
- **Talk before anything big.** A change to the contract, a breaking change, a new dependency in a
  core package or a new adapter needs an agreed issue first; [GOVERNANCE.md](GOVERNANCE.md#how-decisions-are-made)
  says why and how long it stays open.

## Setup

Node 20+, pnpm 10, Docker (for adapter tests), .NET 10 SDK (for `dotnet/`).

```sh
pnpm install
pnpm test                 # unit + widget + contract suite (TypeScript server)
pnpm typecheck && pnpm lint
```

Adapter tests need real services:

```sh
docker compose -f docker-compose.test.yml up -d
pnpm test:adapters
docker compose -f docker-compose.test.yml down
```

Browser tests (`pnpm build` first; Chromium via `npx playwright install chromium`):

```sh
npx playwright test
```

.NET:

```sh
cd dotnet
dotnet test
./tests/run-contract.sh
dotnet test --project tests/Earful.IntegrationTests   # needs the compose services
```

`dotnet test` runs on Microsoft.Testing.Platform (`dotnet/global.json`). It passes options it does
not know to the test app, which then runs nothing and fails ("Zero tests ran"); `--nologo` is one.
Each test project sets `--minimum-expected-tests` in its `.csproj`, so a run with fewer tests fails:
raise the number when you add tests, and lower it only with a reason in the commit message.

### Fuzzing

The structural sanitizer parses untrusted bytes, so both implementations are fuzzed with
mutations of the crafted corpus, its golden outputs and real pictures (bit flips, truncation,
length fields set to edge values, chunks, boxes and segments duplicated, swapped or dropped). The
properties: no exception, no hang, nothing allocated from declared sizes, the output re-sniffs as
the same kind and is at most 64 bytes larger, and sanitizing twice changes nothing. `pnpm test`
and `dotnet test` run them with a fixed seed in a few seconds. Before changing a parser, run them
long with a fresh seed:

```sh
EARFUL_FUZZ_SEED=$RANDOM EARFUL_FUZZ_RUNS=200000 EARFUL_FUZZ_SECONDS=60 \
  pnpm vitest run packages/core/test/sanitize.fuzz.test.ts packages/sharp/test/sharp.fuzz.test.ts
cd dotnet && EARFUL_FUZZ_SEED=$RANDOM EARFUL_FUZZ_RUNS=400000 EARFUL_FUZZ_SECONDS=60 \
  dotnet test --project tests/Earful.Tests -p:TestingPlatformCommandLineArguments="--minimum-expected-tests 1" \
  -- --filter-class "*StructuralSanitizerFuzzTests"
```

A filtered run has fewer tests than the project's `--minimum-expected-tests`, so it lowers that
for the run (an MSBuild property: passed after `--`, the option is given twice and nothing runs).

`EARFUL_FUZZ_SECONDS` is per property. A failure prints the input in base64: add it to
`packages/test-support/src/corpus.ts` as a `fuzz-*` case, regenerate the golden files
(`EARFUL_UPDATE_GOLDEN=1`), and fix both implementations.

To check that both servers give identical results on mutated files, record the TypeScript results
and replay them in .NET:

```sh
EARFUL_FUZZ_RUNS=20000 EARFUL_FUZZ_DIFF=$PWD/fuzz-diff.jsonl pnpm vitest run packages/core/test/sanitize.fuzz.test.ts
cd dotnet && EARFUL_FUZZ_DIFF=$PWD/../fuzz-diff.jsonl dotnet test --project tests/Earful.Tests \
  -p:TestingPlatformCommandLineArguments="--minimum-expected-tests 1" -- --filter-class "*StructuralSanitizerFuzzTests"
```

## How the repository is organised

- `docs/contract.md` is the HTTP contract both servers implement; `contract/` holds its defaults
  (`limits.json`, `messages.json`) and the language-neutral suite (`contract/suite`). A behaviour
  change to the contract changes these first, then both implementations.
- `packages/core` is the TypeScript server library; every adapter is its own package.
- `packages/widget` is the browser side; `packages/react` wraps it.
- `dotnet/` is the .NET implementation of the same contract.

## Rules of thumb

- **Tests first** where you can. A behaviour without a test is a behaviour someone will break.
- **Never silence a failing test** (`skip`, `only`, weaker assertions). Fix the cause or ask.
- **Keep both servers in step.** If you change validation, ordering or messages, update the
  contract docs, the JSON defaults, the suite, and both implementations, or open an issue for the
  half you could not do.
- **No new runtime dependencies in `core` or `widget`.** Adapters may depend on their client
  library, as a peer dependency.
- **Privacy is a feature.** Anything that would send more data to a third party, store more about
  the visitor, or make files public needs a discussion first (see docs/privacy.md).
- Adding an adapter: read the guidelines in [docs/adapters.md](docs/adapters.md) and decide, in an
  issue, whether it lives here or as a [community adapter](docs/community-adapters.md).

## Commits

[Conventional Commits](https://www.conventionalcommits.org/) (`feat(discord): ...`,
`fix(core): ...`). Release Please reads them to version each package and write the changelogs, so
the type decides the version bump: `fix` patch, `feat` minor, `feat!` or `BREAKING CHANGE:` major
(one level lower while a package is 0.x; see [docs/versioning.md](docs/versioning.md)). Use the
package as the scope.

## Breaking changes and deprecations

What may change, and how long a deprecated API is kept, is set by
[docs/versioning.md](docs/versioning.md). In short: deprecate first (`@deprecated` in TypeScript,
`[Obsolete]` in .NET, naming the replacement), keep it working through the deprecation window, then
remove it in a breaking release with a section in [docs/upgrading.md](docs/upgrading.md).

## Dependency updates

Dependabot opens grouped pull requests every Monday for npm, NuGet, GitHub Actions and the test
services, a week after each release (security updates come at once). Please do not open a pull
request that only bumps a version; do send one if an upgrade needs code changes. Before merging a
Dependabot pull request, a maintainer reads the whole diff, checks that CI ran and passed for the
affected packages, and investigates every failure rather than re-running until green. Actions are
pinned by commit SHA with the version in a comment; keep it that way when you edit a workflow.

## Releases

Maintainers only, and mostly automatic:

1. Release Please keeps a release pull request open on `main`, listing every package whose version
   will change and its changelog.
2. Merging it tags each changed package (`core-v0.2.0`, `dotnet-v0.2.0`, ...) and creates its GitHub
   Release.
3. When publishing is switched on, the same workflow publishes the changed npm packages with
   provenance and the NuGet packages with attestations, and attaches an SBOM to each release
   (`.github/workflows/release-please.yml`).

Nobody publishes from a laptop: every published version can be traced to the commit and workflow
that built it.

## Pull requests

Describe what changes for someone running it, link the issue, and tick the template's checklist.
CI must be green.

By contributing you agree that your contributions are licensed under the MIT licence, and to follow
the [Code of Conduct](CODE_OF_CONDUCT.md). How the project is run, and how to become a maintainer, is
in [GOVERNANCE.md](GOVERNANCE.md).
