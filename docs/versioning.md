# Versioning, stability and supported runtimes

What you can rely on when you upgrade, and for how long. Modelled on JUnit's
[API evolution](https://docs.junit.org/current/api-evolution.html) policy and Testcontainers'
[incubating modules](https://java.testcontainers.org/contributing/#incubating-modules).

## Three things carry versions

| What | Version | Where it is recorded |
|---|---|---|
| Each npm package (`@earful-dev/core`, `@earful-dev/postgres`, ...) | Its own [SemVer](https://semver.org/) | `packages/<name>/package.json`, `packages/<name>/CHANGELOG.md`, tag `<name>-vX.Y.Z` |
| The .NET packages (`Earful.*`) | One SemVer for all of them | `dotnet/Directory.Build.props`, `dotnet/CHANGELOG.md`, tag `dotnet-vX.Y.Z` |
| The HTTP contract between widget and server | A major number only (now **1**) | [docs/contract.md](contract.md) |

Versions are not edited by hand. [Release Please](https://github.com/googleapis/release-please)
reads the [Conventional Commits](https://www.conventionalcommits.org/) on `main` and proposes each
release (`release-please-config.json`): `fix:` is a patch, `feat:` a minor, `feat!:` or a
`BREAKING CHANGE:` footer a major.

## Before 1.0

Everything is 0.x, and the ordinary 0.x rule applies: **a breaking change bumps the minor
version** (0.3.0 to 0.4.0), and features and fixes bump the patch. Release Please is configured
that way (`bump-minor-pre-major`, `bump-patch-for-minor-pre-major`), so pin `~0.3.0` (npm) or
`[0.3.0, 0.4.0)` (NuGet) if you want only compatible updates. Every breaking change still gets a
changelog entry under "Breaking changes" and a section in [docs/upgrading.md](upgrading.md).

1.0 means the public API below has been stable for a while and the contract is unlikely to need a
version 2. [ROADMAP.md](../ROADMAP.md) tracks what is left.

## Stability levels (from 1.0)

Every exported type, function and option has one of these levels. The level is part of the API
documentation.

| Level | Promise | How it is marked |
|---|---|---|
| **Stable** | No incompatible change within the major version. | The default for anything exported and not marked otherwise. |
| **Experimental** | New and looking for feedback. May change or go away in any minor release, said so in the changelog. | TypeScript: `@experimental` in the doc comment. .NET: `[Experimental("EARFUL0xx")]`, which makes the compiler warn until you opt in. |
| **Deprecated** | Still works, has a replacement, will be removed. | TypeScript: `@deprecated` with the replacement. .NET: `[Obsolete("Use X instead.")]`. |
| **Internal** | Not part of the API, even if reachable. May change in any release. | TypeScript: not exported from a package entry point, or `@internal`. .NET: `internal`. |

A level applies to a type and all its members; a member may declare a *less* stable level than
its type, never a more stable one (JUnit's rule).

New adapters start **Experimental** for at least three months and one minor release, the way
Testcontainers incubates new modules, and are promoted when they have users and no open design
questions.

These markers are not on the code yet; adding them is a follow-up (see
[docs/oss-practices.md](oss-practices.md#follow-ups-that-need-code-changes)).

## Deprecation

1. Mark the item Deprecated and name the replacement in the message, in a commit of its own,
   `feat(<package>): deprecate X in favour of Y`, so the changelog says so. Label the pull request
   `deprecation`.
2. Keep it working for **at least one minor release and at least three months**, whichever is
   longer.
3. Remove it only in the next major release, with a section in [docs/upgrading.md](upgrading.md).

Before 1.0 the window is one minor release.

## The HTTP contract

The contract is versioned on its own, so a widget and a server from different releases keep
working together:

- Additive changes (an optional field, a new error key) are made within version 1
  ([docs/contract.md](contract.md)). For that to be safe, a server must accept a report carrying a
  field it does not know, and the widget must ignore response fields it does not know. The suite
  does not pin this yet; adding those cases is a follow-up.
- Removing or renaming anything, or changing a status code, makes version 2. A server release that
  speaks version 2 keeps accepting version 1 for at least one major release of each server.
- Both servers pass the same suite (`contract/suite`) before a contract change is released.

## Supported runtimes

Earful supports the runtimes their own projects still support, and tests every one in CI
(`.github/workflows/node.yml`, `.github/workflows/dotnet.yml`).

| Runtime | Supported | Notes |
|---|---|---|
| Node.js | Active and maintenance LTS lines: **22, 24, 26** | Node 20 left support on 2026-04-30. The packages still declare `"node": ">=20"`; raising it to `>=22` is a follow-up. |
| Bun, Deno | Best effort | `@earful-dev/core` uses only web-standard `Request`/`Response`; not tested in CI. |
| .NET | The current LTS: **.NET 10** (supported to 2028-11-14) | The libraries target `net10.0`. CI builds and runs unit tests on Linux and Windows. |
| Browsers (widget) | Current Chromium-based browsers are tested in CI (Playwright) | Firefox and Safari are not tested in CI yet. Tab capture and recording use `getDisplayMedia`, which phones do not offer; there the widget offers attaching a file instead. |

Dropping a runtime that its own project no longer supports is done in a **minor** release with a
changelog note. Dropping a runtime that is still supported is a breaking change.

## Compatibility matrix

The client libraries are peer dependencies, so you bring your own version within these ranges.
The services are what CI runs the adapter tests against (`docker-compose.test.yml`).

| Package | Works with | Tested against |
|---|---|---|
| `@earful-dev/react` | `react` >= 18 | React from the lockfile |
| `@earful-dev/postgres` | `pg` >= 8 | PostgreSQL 17 |
| `@earful-dev/mongodb` | `mongodb` driver >= 6 (driver 6 for MongoDB 4.2 and Cosmos DB, which driver 7 refuses) | MongoDB 8 (driver 7), MongoDB 4.2 (driver 6) |
| `@earful-dev/s3` | `@aws-sdk/client-s3` >= 3 | Adobe S3Mock 5 |
| `@earful-dev/azure-blob` | `@azure/storage-blob` >= 12 | Azurite 3 |
| `Earful.MongoDB` | `MongoDB.Driver` 3.x | MongoDB 8, MongoDB 4.2 |
| `Earful.PostgreSql` | `Npgsql` 10.x | PostgreSQL 17 |
| `Earful.AzureBlob` | `Azure.Storage.Blobs` 12.x | Azurite 3 |

| Widget | Server | Contract |
|---|---|---|
| `@earful-dev/widget` 0.x | `@earful-dev/core` 0.x, `Earful.AspNetCore` 0.x | 1 |

When a new peer-dependency major comes out, it is tested and the range widened in a `feat:`
release; until then it may work, but it is not promised.
