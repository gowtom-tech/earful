# Open-source practices

The practices that keep long-lived open-source projects alive, which ones Earful follows, and what
is still to do. Researched on 2026-11-07 from the projects' own repositories and sites; every row
links its source.

## The guiding star: Testcontainers

[Testcontainers](https://testcontainers.com/) is the closest well-run project to Earful's shape:

- **One concept, many implementations.** The same API idea in Java, Go, .NET, Node.js, Python, Rust
  and more, each in its own repository with its own docs site, kept recognisably the same. Earful
  is one HTTP contract with a TypeScript and a .NET implementation, kept the same by a shared
  contract suite.
- **A small core and an ecosystem of modules.** Each technology (PostgreSQL, Kafka, ...) is a module
  on top of the core. Earful's stores and notifiers are the same idea.
- **Explicit rules for modules**, a public [modules catalogue](https://testcontainers.com/modules/)
  fed by a [community registry](https://github.com/testcontainers/community-module-registry), and a
  clear split between modules the core team maintains and community modules their authors maintain.
- **Written governance** across all the languages: a
  [steering committee, language leads and community maintainers](https://github.com/testcontainers/.github/blob/main/GOVERNANCE.md),
  and a published [funding policy](https://github.com/testcontainers/.github/blob/main/FUNDING.md).
- **Automated hygiene** in every repository: issue forms, release notes from labels, Dependabot,
  and, in .NET, [CodeQL](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/codeql-analysis.yml)
  and [OpenSSF Scorecard](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/scorecard-analysis.yml)
  with actions pinned by commit SHA.

Where Testcontainers is thin, we borrow from **JUnit**, which has lasted 25 years by being strict
about API evolution: every public type carries a
[stability status](https://docs.junit.org/current/api-evolution.html) (`@API` from
[API Guardian](https://github.com/apiguardian-team/apiguardian)), there is a written
[deprecation process](https://github.com/junit-team/junit-framework/blob/main/CONTRIBUTING.md#deprecation),
a [migration guide](https://docs.junit.org/current/migrating-from-junit4.html) for the big move, and
a [security policy](https://github.com/junit-team/junit-framework/blob/main/SECURITY.md) with a
supported-versions table. And from the **OpenSSF**:
[Scorecard checks](https://github.com/ossf/scorecard/blob/main/docs/checks.md) and the
[Best Practices badge criteria](https://www.bestpractices.dev/en/criteria/0).

## What matters most

If only five things get done, these are the ones that decide whether Earful survives:

1. **A written stability promise, then keeping it.** People build on a library when they know what
   an upgrade can break. JUnit's statuses and deprecation window are the model
   ([docs/versioning.md](versioning.md)).
2. **The contract suite as the thing that keeps the implementations together.** Testcontainers
   keeps its languages alike by convention; Earful can do better because both servers must pass
   the same tests. Every behaviour change goes through it.
3. **An ecosystem that does not need the maintainers.** Adapter guidelines, a catalogue, and a
   community tier mean a new store or notifier does not have to wait for, or be maintained by,
   the core team ([docs/adapters.md](adapters.md), [docs/community-adapters.md](community-adapters.md)).
4. **Continuity.** Governance that names who decides, how to become a maintainer, and what
   happens if the one maintainer disappears; at least two people able to publish
   ([GOVERNANCE.md](../GOVERNANCE.md)).
5. **A trustworthy supply chain.** A feedback widget runs on other people's pages and handles their
   visitors' screenshots. Pinned actions, least-privilege tokens, private vulnerability reporting
   and releases with provenance are what make it safe to adopt.

## Checklist

Status: **Already** in Earful before this work; **Now** added on this branch; **When public**
waits for the repository to be public (most need GitHub settings or public visibility);
**Later** is worth doing but not at this stage; **No** does not fit, with the reason.

### Shape and documentation

| Practice | Source | Status | In Earful |
|---|---|---|---|
| README with what it is, quick start per platform, package table | [Testcontainers Java README](https://github.com/testcontainers/testcontainers-java/blob/main/README.md) | Already | [README.md](../README.md) |
| README badges: CI, package versions, Scorecard, licence | [Testcontainers .NET README](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/README.md) | Now | Top of [README.md](../README.md) (they render once public and published) |
| One shared spec the implementations conform to | Testcontainers keeps languages alike by convention | Already | [docs/contract.md](contract.md) and the contract suite, run by both servers |
| Docs site, MkDocs Material, one page per module | [Testcontainers Java mkdocs.yml](https://github.com/testcontainers/testcontainers-java/blob/main/mkdocs.yml), [Node mkdocs.yml](https://github.com/testcontainers/testcontainers-node/blob/main/mkdocs.yml) | Now (skeleton) | [mkdocs.yml](../mkdocs.yml), [docs/index.md](index.md), built with `--strict` in [docs.yml](../.github/workflows/docs.yml). Material for MkDocs reaches end of life in May 2027; [Zensical](https://zensical.org/) reads the same `mkdocs.yml` |
| Publish the docs site | Testcontainers hosts per-language sites (java.testcontainers.org, ...) | When public | Needs a host (GitHub Pages or Netlify) and a domain: decision below |
| Modules catalogue with core / community tiers | [testcontainers.com/modules](https://testcontainers.com/modules/), [registry format](https://github.com/testcontainers/community-module-registry) | Now | [docs/community-adapters.md](community-adapters.md) |
| Module contribution guidelines (does it need to be a module? must/should checklist) | [Java contributing: new modules](https://java.testcontainers.org/contributing/), [Go modules: community vs in-repo](https://github.com/testcontainers/testcontainers-go/blob/main/docs/modules/index.md) | Now | [docs/adapters.md](adapters.md#guidelines) |
| Incubating period for new modules (3 months) | [Java contributing: incubating modules](https://java.testcontainers.org/contributing/) | Now (policy) | New adapters start Experimental: [docs/versioning.md](versioning.md#stability-levels-from-10) |
| Scaffolding tool for new modules | [Go `modulegen`](https://github.com/testcontainers/testcontainers-go/blob/main/docs/modules/index.md) | Later | Copying an existing adapter is enough at eleven packages; revisit with community adapters |
| Migration guide for breaking releases | [JUnit: migrating from JUnit 4](https://docs.junit.org/current/migrating-from-junit4.html) | Now | [docs/upgrading.md](upgrading.md) |
| Notes for coding agents | [Testcontainers Node AGENTS.md](https://github.com/testcontainers/testcontainers-node/blob/main/AGENTS.md) | Now | [AGENTS.md](../AGENTS.md) |
| Dev container / Codespaces | [Testcontainers Java .devcontainer](https://github.com/testcontainers/testcontainers-java/tree/main/.devcontainer) | Later | Setup is `pnpm install` plus Docker; add when outside contributors ask |
| Template repository for bug reproductions | [testcontainers-java-repro](https://github.com/testcontainers/testcontainers-java-repro) | No | The bug form asks for the smallest setup; `examples/node-server` is the starting point |

### Community and governance

| Practice | Source | Status | In Earful |
|---|---|---|---|
| Licence file (OSI) | [Scorecard: License](https://github.com/ossf/scorecard/blob/main/docs/checks.md#license) | Already | [LICENSE](../LICENSE) (MIT) |
| Code of Conduct (Contributor Covenant) | [Testcontainers .NET](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/CODE_OF_CONDUCT.md) | Already | [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md); reports through GitHub only |
| Written governance: roles, decisions, onboarding, amendments | [Testcontainers GOVERNANCE.md](https://github.com/testcontainers/.github/blob/main/GOVERNANCE.md) | Now | [GOVERNANCE.md](../GOVERNANCE.md) (lead maintainer, implementation leads, maintainers, adapter owners) |
| Maintainers list and continuity plan | [Testcontainers Java AUTHORS](https://github.com/testcontainers/testcontainers-java/blob/main/AUTHORS), [governance](https://github.com/testcontainers/.github/blob/main/GOVERNANCE.md) | Now | [MAINTAINERS.md](../MAINTAINERS.md); backup owner @ngowran |
| CODEOWNERS | [Testcontainers Java](https://github.com/testcontainers/testcontainers-java/blob/main/.github/CODEOWNERS) | Now | [.github/CODEOWNERS](../.github/CODEOWNERS) |
| CONTRIBUTING with setup, rules, how to pick work | [Java contributing](https://java.testcontainers.org/contributing/), [JUnit CONTRIBUTING](https://github.com/junit-team/junit-framework/blob/main/CONTRIBUTING.md) | Already, extended now | [CONTRIBUTING.md](../CONTRIBUTING.md): before you start, deprecations, dependency updates, releases |
| Adopters list | Not in Testcontainers' repositories; common in CNCF projects | Now | [ADOPTERS.md](../ADOPTERS.md): ChooseLocal and Algomancer |
| Public roadmap | Testcontainers language leads own a roadmap ([governance](https://github.com/testcontainers/.github/blob/main/GOVERNANCE.md)) | Now | [ROADMAP.md](../ROADMAP.md) (1.0 criteria still a draft) |
| GitHub Discussions for questions | [Java issue config](https://github.com/testcontainers/testcontainers-java/blob/main/.github/ISSUE_TEMPLATE/config.yml) | When public | Linked from the issue chooser and README already; enable in Settings |
| Chat (Slack) | [slack.testcontainers.org](http://slack.testcontainers.org) | No | Too early: Discussions is enough until there is a community to chat |
| Funding (GitHub Sponsors, Open Collective) and a published funding policy | [FUNDING.md](https://github.com/testcontainers/.github/blob/main/FUNDING.md), [FUNDING.yml](https://github.com/testcontainers/testcontainers-java/blob/main/.github/FUNDING.yml) | No | None for now ([GOVERNANCE.md](../GOVERNANCE.md#money)); revisit after going public |
| Stale-issue bot | [Node close-inactive-issues](https://github.com/testcontainers/testcontainers-node/blob/main/.github/workflows/close-inactive-issues.yml) | No | Closing reports for silence hurts a young project; revisit if triage falls behind |
| Ask that issues are not AI-written | [JUnit CONTRIBUTING](https://github.com/junit-team/junit-framework/blob/main/CONTRIBUTING.md) | No | Earful is built with agents ([AGENTS.md](../AGENTS.md)); judge contributions on quality |
| Contributor sign-off: DCO or CLA | [JUnit dco.yml](https://github.com/junit-team/junit-framework/blob/main/.github/dco.yml) and CLA statement, [developercertificate.org](https://developercertificate.org/) | No | Inbound = outbound MIT, stated in CONTRIBUTING (Testcontainers does the same) |

### Contribution flow

| Practice | Source | Status | In Earful |
|---|---|---|---|
| Issue forms (not free text) with a module/package picker | [Java bug form](https://github.com/testcontainers/testcontainers-java/blob/main/.github/ISSUE_TEMPLATE/bug_report.yaml) | Already, extended now | [Bug](../.github/ISSUE_TEMPLATE/bug_report.yml), [feature](../.github/ISSUE_TEMPLATE/feature_request.yml), new [adapter](../.github/ISSUE_TEMPLATE/new_adapter.yml) form |
| Blank issues off; questions and security routed elsewhere | [Java issue config](https://github.com/testcontainers/testcontainers-java/blob/main/.github/ISSUE_TEMPLATE/config.yml) | Already, extended now | [config.yml](../.github/ISSUE_TEMPLATE/config.yml) |
| PR template: what, why, related issues, how to test | [.NET PR template](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/pull_request_template.md), [Java PR template](https://github.com/testcontainers/testcontainers-java/blob/main/.github/pull_request_template.md) | Already, extended now | [pull_request_template.md](../.github/pull_request_template.md): testing, public API, docs |
| Labels as code | [.NET settings.yml labels](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/settings.yml) | Now | [.github/labels.yml](../.github/labels.yml), synced by [labels.yml](../.github/workflows/labels.yml) (never deletes) |
| Labels applied by path (`modules/*`) | [Java labeler.yml](https://github.com/testcontainers/testcontainers-java/blob/main/.github/labeler.yml) | Later | Needs `pull_request_target`, which Scorecard's Dangerous-Workflow check watches; not worth it at this size |
| `good first issue` / `help wanted` | [.NET labels](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/settings.yml) | Now | In labels.yml, linked from CONTRIBUTING |
| "Don't send PRs that only bump a dependency" | [Java PR template](https://github.com/testcontainers/testcontainers-java/blob/main/.github/pull_request_template.md) | Now | CONTRIBUTING, "Dependency updates" |

### Releases and versioning

| Practice | Source | Status | In Earful |
|---|---|---|---|
| Automated release notes grouped by change type | [Release Drafter in Java](https://github.com/testcontainers/testcontainers-java/blob/main/.github/release-drafter.yml) and [.NET](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/release-drafter.yml) | Already (Release Please), polished now | Release Please fits a many-package monorepo better (per-package versions and changelogs); [changelog sections](../release-please-config.json) now set. Per-package changelogs from 0.1.0, and a local flow while Actions are off ([RELEASING.md](../RELEASING.md)) |
| Conventional Commits enforced, so the version bump cannot be skipped | ChooseLocal's `check-conventional-commit.mjs`; [Conventional Commits](https://www.conventionalcommits.org/) (none of Testcontainers, vitest, Polly or TanStack checks this: they use release labels or changesets) | Now | commit-msg and pre-push hooks installed by `pnpm install`; [commits.yml](../.github/workflows/commits.yml) checks commits and the PR title |
| Semantic versioning, per package | [JUnit: version and status](https://docs.junit.org/current/api-evolution.html) | Already | Release Please manifest |
| Written stability levels (Stable / Experimental / Deprecated / Internal) | [JUnit API evolution](https://docs.junit.org/current/api-evolution.html), [Testcontainers `@UnstableAPI`](https://github.com/testcontainers/testcontainers-java/blob/main/core/src/main/java/org/testcontainers/UnstableAPI.java) | Now (policy) | [docs/versioning.md](versioning.md); markers on the code are a follow-up |
| Deprecation process and window | [JUnit CONTRIBUTING: deprecation](https://github.com/junit-team/junit-framework/blob/main/CONTRIBUTING.md#deprecation) | Now | [docs/versioning.md](versioning.md#deprecation) |
| Supported runtimes and supported versions, written down | [JUnit SECURITY.md](https://github.com/junit-team/junit-framework/blob/main/SECURITY.md), [Node release schedule](https://github.com/nodejs/Release), [.NET support policy](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core) | Now | [docs/versioning.md](versioning.md#supported-runtimes), [SECURITY.md](../SECURITY.md) |
| Compatibility matrix (peer dependencies, services, contract) | Testcontainers module pages list dependency information ([Java contributing](https://java.testcontainers.org/contributing/)) | Now | [docs/versioning.md](versioning.md#compatibility-matrix) |
| Written release process anyone with rights can follow | [Java RELEASING.md](https://github.com/testcontainers/testcontainers-java/blob/main/RELEASING.md) | Now | [RELEASING.md](../RELEASING.md): the workflow, or `scripts/release.sh` while Actions are off |
| Publish from CI on release, never from a laptop | [Node npm-publish.yml](https://github.com/testcontainers/testcontainers-node/blob/main/.github/workflows/npm-publish.yml) | Now (off) | Jobs in [release-please.yml](../.github/workflows/release-please.yml), off until `EARFUL_PUBLISH` is `true` |

### Security and supply chain (OpenSSF)

| Practice | Source | Status | In Earful |
|---|---|---|---|
| SECURITY.md: private reporting, supported versions, timelines | [.NET SECURITY.md](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/SECURITY.md), [JUnit SECURITY.md](https://github.com/junit-team/junit-framework/blob/main/SECURITY.md), [Scorecard: Security-Policy](https://github.com/ossf/scorecard/blob/main/docs/checks.md#security-policy) | Already, extended now | [SECURITY.md](../SECURITY.md); GitHub private vulnerability reporting is the only channel, as in Testcontainers .NET |
| Private vulnerability reporting switched on | [GitHub docs](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) | When public | Settings, Security; linked from SECURITY.md and the issue chooser already |
| Least-privilege workflow tokens (`permissions: {}` at the top, per-job grants) | [Scorecard: Token-Permissions](https://github.com/ossf/scorecard/blob/main/docs/checks.md#token-permissions), [.NET workflows](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/scorecard-analysis.yml) | Now | Every workflow in [.github/workflows](../.github/workflows) |
| Actions pinned by commit SHA, version in a comment | [Scorecard: Pinned-Dependencies](https://github.com/ossf/scorecard/blob/main/docs/checks.md#pinned-dependencies), [.NET workflows](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/codeql-analysis.yml) | Now | Every workflow; test service images pinned by tag |
| No credentials left in checkouts (`persist-credentials: false`) | [.NET scorecard workflow](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/scorecard-analysis.yml), [zizmor](https://docs.zizmor.sh/) | Now | Every checkout |
| Workflow static analysis | [JUnit zizmor workflow](https://github.com/junit-team/junit-framework/blob/main/.github/workflows/_zizmor-analysis.yml) | Now | [zizmor.yml](../.github/workflows/zizmor.yml); passes with no findings |
| Dependency update tool, grouped, with cooldown | [Node dependabot.yml](https://github.com/testcontainers/testcontainers-node/blob/main/.github/dependabot.yml), [Java contributing: reviewing Dependabot PRs](https://java.testcontainers.org/contributing/), [Scorecard: Dependency-Update-Tool](https://github.com/ossf/scorecard/blob/main/docs/checks.md#dependency-update-tool) | Now | [.github/dependabot.yml](../.github/dependabot.yml): npm, NuGet, Actions, Compose, docs |
| Dependency review on PRs (vulnerabilities, licences) | [Node dependency-review.yml](https://github.com/testcontainers/testcontainers-node/blob/main/.github/workflows/dependency-review.yml) | Now (runs when public) | [dependency-review.yml](../.github/workflows/dependency-review.yml); refuses copyleft licences |
| SAST: CodeQL | [.NET CodeQL](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/codeql-analysis.yml), [Scorecard: SAST](https://github.com/ossf/scorecard/blob/main/docs/checks.md#sast) | Now (runs when public) | [codeql.yml](../.github/workflows/codeql.yml): Actions, TypeScript, C# |
| OpenSSF Scorecard workflow and badge | [.NET Scorecard](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/scorecard-analysis.yml), [JUnit badges](https://github.com/junit-team/junit-framework/blob/main/SECURITY.md) | Now (runs when public) | [scorecard.yml](../.github/workflows/scorecard.yml), badge in README |
| npm provenance / trusted publishing (OIDC, no token) | [npm provenance](https://docs.npmjs.com/generating-provenance-statements), [npm trusted publishers](https://docs.npmjs.com/trusted-publishers) | Now (off) | npm job in release-please.yml, publishing what npm-build packed (only it can mint the token); Testcontainers Node still publishes with a token |
| NuGet trusted publishing | [NuGet trusted publishing](https://learn.microsoft.com/en-us/nuget/nuget-org/trusted-publishing), [NuGet/login](https://github.com/NuGet/login) | Now (off) | NuGet job in release-please.yml |
| Signed releases / build provenance | [Scorecard: Signed-Releases](https://github.com/ossf/scorecard/blob/main/docs/checks.md#signed-releases), [attest-build-provenance](https://github.com/actions/attest-build-provenance); Testcontainers Java signs with GPG ([RELEASING.md](https://github.com/testcontainers/testcontainers-java/blob/main/RELEASING.md)) | Now (off) | npm provenance; attestations for `.nupkg` |
| SBOM with each release | [Scorecard: SBOM](https://github.com/ossf/scorecard/blob/main/docs/checks.md#sbom) | Now (off) | CycloneDX SBOM attached to each GitHub Release by release-please.yml |
| Branch protection / rulesets on `main` | [Scorecard: Branch-Protection](https://github.com/ossf/scorecard/blob/main/docs/checks.md#branch-protection), [GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) | When public | Settings listed below |
| Code review before merge | [Scorecard: Code-Review](https://github.com/ossf/scorecard/blob/main/docs/checks.md#code-review) | When public | With one maintainer, required reviews would block every change; turn on with the second maintainer |
| OpenSSF Best Practices badge | [Criteria](https://www.bestpractices.dev/en/criteria/0), [JUnit's badge](https://github.com/junit-team/junit-framework/blob/main/SECURITY.md) | When public | Self-assessment at bestpractices.dev; most "passing" criteria are met by this checklist |
| Reserve package namespaces | [NuGet ID prefix reservation](https://learn.microsoft.com/en-us/nuget/nuget-org/id-prefix-reservation) | When public | `Earful.` prefix on NuGet, `@earful-dev` org on npm |
| SPDX licence headers / REUSE | [reuse.software](https://reuse.software/) | Later | Would touch every source file in `packages/*/src` and `dotnet/src`; follow-up after the migrations land |
| Fuzzing | [Scorecard: Fuzzing](https://github.com/ossf/scorecard/blob/main/docs/checks.md#fuzzing) | Now | Fixed-seed fuzz tests of both sanitizers in every test run; a weekly long run with a fresh seed and a differential check between the servers ([fuzz.yml](../.github/workflows/fuzz.yml), `scripts/fuzz.sh`) |
| Reproducible builds check | [JUnit reproducible-build workflow](https://github.com/junit-team/junit-framework/blob/main/.github/workflows/_reproducible-build.yml) | Later | After publishing exists |

### CI

| Practice | Source | Status | In Earful |
|---|---|---|---|
| Tests on every PR, lint, typecheck, format check | [Scorecard: CI-Tests](https://github.com/ossf/scorecard/blob/main/docs/checks.md#ci-tests) | Already | node.yml, dotnet.yml (Actions are off while private) |
| Runtime matrix | [Node checks.yml: Node 22 and 24](https://github.com/testcontainers/testcontainers-node/blob/main/.github/workflows/checks.yml) | Now | Node 22, 24, 26; .NET 10 on Linux and Windows |
| Tests against real services in containers | Testcontainers itself | Already | `docker-compose.test.yml`, adapter jobs |
| Concurrency groups cancel superseded runs | [.NET workflows](https://github.com/testcontainers/testcontainers-dotnet/blob/develop/.github/workflows/codeql-analysis.yml) | Now | All PR workflows |
| Docs build and link check in CI | Testcontainers deploys its docs with Netlify ([Java README badge](https://github.com/testcontainers/testcontainers-java/blob/main/README.md)) | Now | [docs.yml](../.github/workflows/docs.yml), [scripts/check-links.mjs](../scripts/check-links.mjs) |
| Coverage, with floors that fail the build | [Polly: per-project thresholds](https://github.com/App-vNext/Polly/blob/HEAD/cake.cs), offline; Testcontainers .NET reports to SonarCloud, Node collects without a threshold ([test-template.yml](https://github.com/testcontainers/testcontainers-node/blob/HEAD/.github/workflows/test-template.yml)) | Now | `pnpm test:coverage` (thresholds in `vitest.config.ts`), `pnpm test:dotnet:coverage` (`dotnet/coverage-floor.json`); offline, no hosted service. On 2026-11-09: TypeScript lines 87.5%, branches 79.4%; .NET lines 83.8%, branches 80.8% |
| Everything CI runs, in one local command | Polly's `build.ps1`/Cake, Testcontainers .NET's Cake build | Now | `pnpm check` ([scripts/check.mjs](../scripts/check.mjs)); Actions are off while private, so this is the gate |

### Package and API quality

| Practice | Source | Status | In Earful |
|---|---|---|---|
| publint and @arethetypeswrong/cli on every package | [TanStack Query `test:build`](https://github.com/TanStack/query/blob/HEAD/packages/query-core/package.json) | Now | `pnpm check:packages` packs each package as published and runs both (attw with the `esm-only` profile: the packages are ESM) |
| Smoke test of the packed package, installed apart from the workspace | [Testcontainers Node smoke-test job](https://github.com/testcontainers/testcontainers-node/blob/HEAD/.github/workflows/checks.yml) | Now | `pnpm check:packages` imports every export of every tarball in plain Node, and checks the shipped imports against the declared dependencies |
| Public API reports for TypeScript, checked in | [API Extractor](https://api-extractor.com/) | Now | `packages/*/api/*.api.md`, `pnpm api` |
| .NET public API files (PublicApiAnalyzers) | [Polly eng/Library.targets](https://github.com/App-vNext/Polly/blob/HEAD/eng/Library.targets) | Now | `dotnet/src/*/PublicAPI.Shipped.txt` and `Unshipped.txt` |
| NuGet package validation against the last release | [Polly eng/Library.targets](https://github.com/App-vNext/Polly/blob/HEAD/eng/Library.targets) (`PackageValidationBaselineVersion`) | Now | Baseline 0.2.1, packed from its tag by `scripts/dotnet-baseline.sh` (offline, nothing on nuget.org yet) |
| Deterministic, Source Link-ed packages with symbols | [Polly Directory.Build.props](https://github.com/App-vNext/Polly/blob/HEAD/Directory.Build.props) | Now | `dotnet/src/Directory.Build.props`: `ContinuousIntegrationBuild` in CI, embedded sources, `.snupkg` |
| Bundle size budgets | [TanStack Query .size-limit.json](https://github.com/TanStack/query/blob/HEAD/.size-limit.json) | Now | `.size-limit.json`: the widget's `<script>` build, entries and the React wrapper, about 5% over today's 6.8 to 7.3 kB (brotli) |
| Lockfile deduplication check | [vitest ci.yml](https://github.com/vitest-dev/vitest/blob/HEAD/.github/workflows/ci.yml) (`pnpm dedupe --check`) | Now | node.yml lint job, `pnpm check` |
| actionlint on the workflows | [vitest ci.yml](https://github.com/vitest-dev/vitest/blob/HEAD/.github/workflows/ci.yml), [Polly lint.yml](https://github.com/App-vNext/Polly/blob/HEAD/.github/workflows/lint.yml) | Now | zizmor.yml, `pnpm check` (Docker image pinned by digest) |
| Unused files, exports and dependencies (knip) | [Testcontainers Node knip.jsonc](https://github.com/testcontainers/testcontainers-node/blob/HEAD/knip.jsonc), vitest, TanStack | Later | `check:packages` already catches an undeclared runtime import; knip needs a config for the workspace's test helpers |
| Mutation testing | [Polly mutation-tests.yml](https://github.com/App-vNext/Polly/blob/HEAD/.github/workflows/mutation-tests.yml) (Stryker.NET) | Later | Worth it for the sanitizers once the parsers settle; slow, so weekly |
| AOT and trimming validation | [Polly: an AOT test app with warnings as errors](https://github.com/App-vNext/Polly/blob/HEAD/cake.cs) | Later | The adapters' client libraries (MongoDB driver, Npgsql) are not all trim-safe; start with `Earful.Core` |
| Type tests against several TypeScript versions | [TanStack Query](https://github.com/TanStack/query/blob/HEAD/packages/query-core/package.json) | Later | The declarations are plain; add when a consumer reports an old-compiler break |
| Tests on Windows and macOS for the TypeScript packages | [vitest ci.yml](https://github.com/vitest-dev/vitest/blob/HEAD/.github/workflows/ci.yml) | Later | .NET already runs on Windows; the TypeScript code has no path handling to speak of |
| Preview packages per pull request (pkg-pr-new) | [vitest](https://github.com/vitest-dev/vitest/blob/HEAD/.github/workflows/cr.yml), [TanStack](https://github.com/TanStack/query/blob/HEAD/.github/workflows/pr.yml) | When public | Needs the hosted pkg.pr.new app and a public repository |
| Spell check and Markdown lint | [Polly gh-pages.yml](https://github.com/App-vNext/Polly/blob/HEAD/.github/workflows/gh-pages.yml) | Later | The docs are small and reviewed; revisit with outside contributors |

## When public

In order, once the maintainers decide to open the repository:

1. Give the backup owner, @ngowran, owner access to the GitHub organisation, the `@earful-dev` npm
   organisation and the NuGet account ([MAINTAINERS.md](../MAINTAINERS.md#continuity)).
2. Make the repository public and switch Actions on. Run the **labels** workflow once by hand.
3. Settings, Security: turn on private vulnerability reporting, Dependabot alerts and security
   updates, secret scanning and push protection; private vulnerability reporting is the only
   security and conduct channel. Settings, Moderation options: accept reported content and send it
   to repository admins (CODE_OF_CONDUCT.md relies on it). Settings, General: turn on Discussions;
   allow squash or rebase merges only; delete branches on merge.
4. A ruleset on `main`: no deletion, no force push, linear history, required status checks (node
   `lint`, `test` matrix, `packages`, `adapters`, `browser`; dotnet `build-test`, `pack`, `contract`,
   `adapters`; commits `conventional`; `docs`; zizmor `zizmor` and `actionlint`; `codeql`), and, once
   there is a second maintainer, one approving review with code owner review.
5. Reserve the names: create the `@earful-dev` npm organisation and apply for the `Earful.` NuGet ID
   prefix.
6. First publish. npm trusted publishing is configured per existing package, so publish 0.1.0 once
   by hand (or with a short-lived token), then add the trusted publisher (repository
   `gowtom-tech/earful`, workflow `release-please.yml`, environment `release`) for every package.
   For NuGet, add the trusted publishing policy for the same workflow and set the `NUGET_USER`
   repository variable. Create the `release` environment, limited to `main`. Then set the
   repository variable `EARFUL_PUBLISH` to `true`.
7. Publish the docs site, register at bestpractices.dev, and check the first Scorecard result.
8. Java: nothing publishes the `dev.earful` modules yet. Publishing to Maven Central needs the
   `dev.earful` namespace verified at central.sonatype.com, a signing key, and a publish job in
   release-please.yml beside the npm and NuGet ones. Until then Java releases are tags, GitHub
   Releases and `java/CHANGELOG.md`, and apps build the modules from source.

## Follow-ups that need code changes

Still to do:

- **Stability markers.** TypeScript: `@experimental`, `@deprecated` and `@internal` doc tags on
  exports; .NET: `[Experimental("EARFUL0xx")]` and `[Obsolete]`. Started: the report events API
  carries `@experimental` and `EARFUL001` ([events.md](events.md)); the rest of the API is not
  marked yet.
- **Contract suite cases for forward compatibility**: a report with an unknown field is accepted,
  and the widget ignores unknown response fields.
- **SPDX headers** (`// SPDX-License-Identifier: MIT`) in source files, and a REUSE check.
- **Firefox and WebKit** projects in `playwright.config.ts`.

Done: the `repository`, `homepage` and `bugs` fields in every package (npm provenance needs them),
`engines.node` raised to `>=22.12`, and `.gitignore` no longer lists tracked files.

## Decisions

Made by the maintainers on 2026-11-07:

- **Security and conduct reports** go through GitHub only (private vulnerability reporting, and
  GitHub's reported content for conduct); there is no email address.
- **Backup owner** for the GitHub organisation, npm and NuGet: @ngowran, for continuity only, not
  an active maintainer or code owner ([GOVERNANCE.md](../GOVERNANCE.md#continuity)).
- **Funding**: none for now; revisit after going public. No `.github/FUNDING.yml`.
- **Governance** as written: one lead maintainer (@kmanjt), lazy consensus with a 7-day window for
  significant changes, emeritus after 12 months without activity.
- **Supported versions after 1.0**: the latest minor of the current major, and the previous major
  for six months after a new major ([SECURITY.md](../SECURITY.md)).
- **No DCO or CLA**: inbound = outbound MIT, as Testcontainers does.

Still open:

- **Docs hosting and domain**: GitHub Pages under `gowtom-tech.github.io/earful`, or a domain.
- **1.0 criteria** in [ROADMAP.md](../ROADMAP.md): a draft.
- **Java distribution**: Maven Central from the first public release, or source only while 0.x.
