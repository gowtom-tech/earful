# Governance

How Earful is run: who decides, how, and what happens when people move on. It is deliberately
small for a young project, and modelled on the
[Testcontainers governance](https://github.com/testcontainers/.github/blob/main/GOVERNANCE.md),
which has one steering committee over many languages, a lead per language, and maintainers per
repository. Earful has one repository and three implementations, so it starts with the same roles
held by fewer people. The people in each role are listed in [MAINTAINERS.md](MAINTAINERS.md).

## Principles

- **Your reports stay yours.** Privacy and data ownership come before features
  ([docs/privacy.md](docs/privacy.md)).
- **One contract, three implementations.** TypeScript, .NET and Java behave the same because all
  three pass the same contract suite. None may drift.
- **Small core, open ecosystem.** Most stores and notifiers should be able to live outside this
  repository ([docs/adapters.md](docs/adapters.md)).
- **Decisions in the open.** Anything that affects users is decided in an issue, discussion or pull
  request that anyone can read.

## Roles

### Lead maintainer

Sets the direction and has the final say when consensus fails. Owns the project's accounts: the
GitHub organisation, the npm `@earful-dev` scope, the NuGet `Earful` prefix, the docs domain and any
funding. Approves new maintainers and changes to this document.

### Implementation leads

At least one per implementation (TypeScript, .NET), like Testcontainers' language leads. Reviews and
approves significant changes, releases and design decisions for that implementation, and keeps it
in step with the contract. Until there are more maintainers, the lead maintainer holds both.

### Maintainers

Regular contributors with write access. They review and merge pull requests, triage issues, answer
discussions and mentor new contributors. Release rights are granted by the lead maintainer.

### Adapter owners

People who look after one adapter maintained in this repository (usually its author). They are
asked to review changes to it and answer its issues. This needs no write access.

### Contributors

Anyone who opens an issue, answers a question, improves the docs or sends a pull request.
[CONTRIBUTING.md](CONTRIBUTING.md) explains how.

## How decisions are made

- **Everyday changes** (fixes, docs, features inside one package) are decided in the pull request.
  One maintainer's approval merges it, once CI is green. A maintainer does not approve their own pull
  request while another maintainer is available.
- **Significant changes** need an issue or discussion first, open for at least **7 days** so people
  can comment. Significant means: a change to the HTTP contract; a breaking change or the removal of
  a deprecated API; a new runtime dependency in `@earful-dev/core`, `@earful-dev/widget` or `Earful.Core`;
  a new adapter in this repository; anything that sends, stores or exposes more visitor data;
  dropping a supported runtime.
- **Consensus first.** Maintainers aim for agreement (lazy consensus: silence after 7 days is
  agreement). If they cannot agree, the implementation lead decides for their implementation, and
  the lead maintainer decides for anything else. The reasons are written in the issue.
- **Security fixes** may be prepared privately and merged without the waiting period
  ([SECURITY.md](SECURITY.md)).

## Becoming a maintainer

Anyone who has made sustained, good-quality contributions (code, reviews, triage, docs) can be
nominated by a maintainer, or can ask. The lead maintainer decides, and the change is a pull request
to [MAINTAINERS.md](MAINTAINERS.md). New maintainers start with triage rights, then write access.

## Stepping down and inactivity

Maintainers can step down at any time by a pull request to MAINTAINERS.md; they move to the emeritus
list, with thanks. A maintainer with no project activity for 12 months is asked whether they want to
stay, and moves to emeritus if they do not answer within 30 days. Their access is removed at the
same time, so write access stays with the people using it.

## Continuity

A project used in other people's production apps must outlive any one person's availability.

- At least **two people** hold owner access to the GitHub organisation and to the npm and NuGet
  publishing accounts, and the release process ([CONTRIBUTING.md](CONTRIBUTING.md#releases)) works
  for either of them without the other. Besides the lead maintainer, that is the **backup owner**
  named in [MAINTAINERS.md](MAINTAINERS.md#continuity). The backup owner is not a maintainer: they
  do not review, merge or release in the normal course of things, and act only under the rules
  below.
- If the lead maintainer cannot be reached for **90 days**, the remaining maintainers may, by
  majority, appoint a new lead maintainer. If there are no other maintainers, the backup owner may
  do so, or may archive the project with a notice in the README.
- If the project is archived, the last release stays published and documented; nothing is unpublished.

## Code of Conduct

Everyone in every project space follows the [Code of Conduct](CODE_OF_CONDUCT.md). Maintainers
enforce it. A report about a maintainer goes to the lead maintainer; a report about the lead
maintainer goes to another maintainer or the backup owner.

## Money

Earful takes no money: no sponsorships, donations or paid support, and so no funding file. This will
be revisited after the repository is public. If it ever changes, how money comes in and how it is
spent will be published, as [Testcontainers does](https://github.com/testcontainers/.github/blob/main/FUNDING.md),
and decided by the maintainers, not by any one sponsor.

## Changing this document

A pull request to this file, open for at least 7 days, approved by the lead maintainer and by a
majority of the other maintainers.
