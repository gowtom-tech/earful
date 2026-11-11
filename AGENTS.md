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

- **No function over a complexity of 15, and no copy-paste inside one package or module**
  ([code quality](docs/code-quality.md)). Extract a function instead. Copies across packages,
  adapters and languages are fine. Never add a file to a known-debt list or grow
  `quality/duplication-baseline.json` to get past a gate.

Checks to run before you say you are done:

```sh
scripts/agent-check            # lint, complexity, duplication, types, Java and .NET analyzers (~15 s)
pnpm install && pnpm check     # every CI gate; --skip services without Docker
```

A public API change shows up as a diff in `packages/*/api/*.api.md` (`pnpm api:update`) or
`dotnet/src/*/PublicAPI.Unshipped.txt`; commit it with the change.
