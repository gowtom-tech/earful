# Notes for coding agents

People and agents follow the same rules: [CONTRIBUTING.md](CONTRIBUTING.md). The ones agents most
often get wrong:

- **Keep both servers in step.** A change to validation, ordering, limits or messages changes
  `docs/contract.md`, `contract/*.json`, the suite in `contract/suite`, `packages/core` *and*
  `dotnet/`. If you can only do one half, say so in the pull request and open an issue for the other.
- **Never silence a test** (`skip`, `only`, weaker assertions, deleting it). Fix the cause or report it.
- **Conventional Commits** decide the version and the changelog: `fix(core): ...`, `feat(discord): ...`,
  `feat!:` for breaking changes, and add a section to `docs/upgrading.md` when you make one.
- **No new runtime dependencies** in `core`, `widget` or `Earful.Core`. Adapters use peer dependencies.
- **Privacy**: nothing new may be sent to a third party, stored about the visitor, or made public
  without a discussion first (`docs/privacy.md`).
- **Do not edit versions or changelogs by hand**; Release Please owns them.

Checks to run before you say you are done:

```sh
pnpm install && pnpm lint && pnpm typecheck && pnpm test
cd dotnet && dotnet build Earful.slnx && dotnet test && ./tests/run-contract.sh
```
