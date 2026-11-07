## What changes for someone running it

<!-- One or two sentences. Link the issue: "Closes #123". Big or contract-level changes should have an
agreed issue first (GOVERNANCE.md, "How decisions are made"). -->

## How it was tested

<!-- Commands you ran, and anything a reviewer should try by hand. -->

## Checklist

- [ ] Tests cover the change (and fail without it).
- [ ] `pnpm lint`, `pnpm typecheck` and `pnpm test` pass; `dotnet test` and `./tests/run-contract.sh` too if `dotnet/` or `contract/` changed.
- [ ] If the contract changed: `docs/contract.md`, `contract/*.json`, the suite and **both** servers are updated (or an issue is open for the other half).
- [ ] Nothing new is sent to a third party, stored about the visitor, or made public (or `docs/privacy.md` explains why).
- [ ] Public API: new exports have doc comments; anything removed or changed incompatibly is a `feat!`/`fix!` with a note in `docs/upgrading.md`; anything deprecated follows [docs/versioning.md](../docs/versioning.md#deprecation).
- [ ] Docs updated (README, `docs/`, the package README) where users would look.
- [ ] Conventional commit subject (`feat(discord): ...`, `fix(core): ...`): it decides the version bump and the changelog.

<!-- New adapter? Also tick the checklist in docs/adapters.md#checklist-for-a-new-package and add the
adapter/<name> label to .github/labels.yml. -->
