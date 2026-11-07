## What changes for someone running it

<!-- One or two sentences. Link the issue. -->

## Checklist

- [ ] Tests cover the change (and fail without it).
- [ ] `pnpm test`, `pnpm typecheck` and `pnpm lint` pass; `dotnet test` too if `dotnet/` changed.
- [ ] If the contract changed: `docs/contract.md`, `contract/*.json`, the suite and **both** servers are updated (or an issue is open for the other half).
- [ ] Nothing new is sent to a third party, stored about the visitor, or made public (or `docs/privacy.md` explains why).
- [ ] Conventional commit subject (`feat(discord): ...`, `fix(core): ...`).
