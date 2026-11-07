# Contributing

Thanks for helping. Small, focused changes with tests are the easiest to review and land.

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
dotnet test --project tests/FeedbackRelay.IntegrationTests   # needs the compose services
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
- Adding an adapter: see [docs/adapters.md](docs/adapters.md).

## Commits and releases

[Conventional Commits](https://www.conventionalcommits.org/) (`feat(discord): ...`,
`fix(core): ...`). Release Please reads them to version each package and write the changelogs, so
the type decides the version bump: `fix` patch, `feat` minor, `feat!` or `BREAKING CHANGE:` major.

## Pull requests

Describe what changes for someone running it, link the issue, and tick the template's checklist.
CI must be green.

By contributing you agree that your contributions are licensed under the MIT licence, and to follow
the [Code of Conduct](CODE_OF_CONDUCT.md).
