# Releasing

Maintainers only. [Release Please](https://github.com/googleapis/release-please) versions every
package on its own, from the [Conventional Commits](CONTRIBUTING.md#commits) since that package's
last release: it opens one release pull request that bumps each changed package and prepends its
changelog entry, and merging it tags each package (`core-v0.2.2`, `dotnet-v0.2.2`, `java-v0.2.7`, ...).

- **Configuration:** [release-please-config.json](release-please-config.json) (one component per npm
  package, `dotnet` for every NuGet package, `java` for every Java module, whose version is
  `java/version.txt`) and [.release-please-manifest.json](.release-please-manifest.json)
  (each package's current version).
- **Changelogs:** `packages/*/CHANGELOG.md`, `dotnet/CHANGELOG.md` and `java/CHANGELOG.md`, written by
  Release Please.
  [CHANGELOG.md](CHANGELOG.md) at the root holds the milestone summaries, by hand.
- **The bump:** `fix`, `perf`, `deps`, `docs`... patch; `feat` minor; `feat!` or a `BREAKING CHANGE:`
  footer major. While a package is 0.x each is one level lower: `feat` is a patch, a breaking change
  a minor. A `Release-As: 1.0.0` footer forces a version. Only commits that touch a package's
  directory count for it; `chore`, `build`, `ci`, `test`, `refactor` and `style` commits do not make
  a release on their own, `docs` commits do (a `docs(...)` commit that touches `packages/core` puts
  "Documentation" in core's next release).

## Releasing while GitHub Actions are off

The repository is private and Actions are off, so [release-please.yml](.github/workflows/release-please.yml)
does not run. [scripts/release.sh](scripts/release.sh) does the same from your machine, with the
Release Please CLI and `gh`'s token:

```sh
pnpm release:dry-run                 # next versions and changelog entries; no GitHub, no network
scripts/release.sh --dry-run --diff  # ... and the exact change the release PR would make to each file
scripts/release.sh pr                # open or refresh the release pull request; review it
scripts/release.sh merge             # squash-merge it
scripts/release.sh tag               # tag each released package and create its GitHub Release
```

`scripts/release.sh all` does `pr`, `merge` and `tag` in one go, and `--rp-dry-run` makes the CLI
read GitHub but write nothing. The dry run reads the local history and tags only, so fetch first
(`git fetch --tags origin`) to see what GitHub would.

After a .NET release, `tag` also commits the new baseline for the .NET API checks (see below) as a
`chore(dotnet)` commit: push it.

Publishing to npm and NuGet happens only in release-please.yml, in the run that creates the
release, so every published version traces to a commit and a workflow. Until Actions are on,
releases are tags, GitHub Releases and changelogs, and the apps vendor the packages.

### First run: push the bootstrap tags

Versions up to 0.2.1 were set by hand, with plain tags (`v0.1.0`, `v0.2.0`, `v0.2.1`). Release
Please needs each package's last release, so every component has a tag for 0.2.1 at the commit
tagged `v0.2.1` (455d59e): `amqp-v0.2.1`, `aws-v0.2.1`, `azure-blob-v0.2.1`, `clamav-v0.2.1`,
`core-v0.2.1`, `discord-v0.2.1`, `dotnet-v0.2.1`, `email-v0.2.1`, `mongodb-v0.2.1`, `postgres-v0.2.1`,
`react-v0.2.1`, `s3-v0.2.1`, `sharp-v0.2.1`, `slack-v0.2.1`, `webhook-v0.2.1` and `widget-v0.2.1`.
They were created locally; `scripts/release.sh pr` refuses to run until they are on GitHub:

```sh
git push origin $(git tag -l '*-v0.2.1' | sed 's|^|refs/tags/|')
```

Java joined later, at 0.2.6, with its own bootstrap tag `java-v0.2.6` on the commit before the
first Java commit (so its first release lists the whole port); push it the same way
(`git push origin refs/tags/java-v0.2.6`) before the first release that includes Java.

`bootstrap-sha` in the configuration is the safety net: should Release Please not find a package's
last release, it reads no further back than that commit instead of the whole history.

The per-package changelogs start with 0.1.0, 0.2.0 and 0.2.1 generated the same way Release Please
writes them, and `.github/release-notes/v0.1.0.md`, `v0.2.0.md` and `v0.2.1.md` hold the notes for
GitHub Releases of those versions:

```sh
gh release create v0.2.1 --verify-tag --title "Earful 0.2.1" --notes-file .github/release-notes/v0.2.1.md
```

## The checks that guard a release

Each runs in `pnpm check` and in CI ([CONTRIBUTING.md](CONTRIBUTING.md#checks)).

- **npm packages** (`pnpm check:packages`): every package packed as published, then publint,
  @arethetypeswrong/cli, its imports against its dependencies, and an import of every export.
- **TypeScript public API** (`pnpm api`): `packages/*/api/*.api.md` must match the built
  declarations. An intended change: `pnpm build && pnpm api:update`, and commit the reports with it.
- **.NET public API**: `PublicAPI.Shipped.txt` is what the last release shipped, `PublicAPI.Unshipped.txt`
  what was added since; the build fails on a public change not recorded there (the IDE's code fix
  adds it). After a .NET release `scripts/release.sh tag` moves Unshipped into Shipped.
- **.NET package validation** (`dotnet pack`): every package is compared with the same package at
  `PackageValidationBaselineVersion` (dotnet/src/Directory.Build.props), packed from its tag into
  `dotnet/.baseline` by `scripts/dotnet-baseline.sh`. A breaking change fails the pack. When it is
  intended (a minor while 0.x, a major after 1.0, with a section in docs/upgrading.md), record it with
  `dotnet pack -p:ApiCompatGenerateSuppressionFile=true` and commit the `CompatibilitySuppressions.xml`;
  it goes once the baseline moves past it. A new package sets `DisablePackageBaselineValidation` to
  `true` in its project until its first release. `scripts/release.sh tag` moves the baseline version.

## When Actions are on

release-please.yml takes over: it keeps the release pull request open on every push to `main`,
and merging it tags, releases and (with `EARFUL_PUBLISH` set) publishes. `scripts/release.sh` is then
only a fallback; do not run both against the same release. The steps to switch publishing on are in
[docs/oss-practices.md](docs/oss-practices.md#when-public).
