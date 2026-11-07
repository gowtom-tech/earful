# Upgrading

One section per release that needs you to change something, newest first. The changelogs
(`packages/*/CHANGELOG.md`, `dotnet/CHANGELOG.md`) list every change; this page only covers what you
have to do, with before-and-after code. The policy that decides what can change, and when, is in
[docs/versioning.md](versioning.md).

Adding a section is part of any pull request that makes a breaking change or removes a deprecated
API (see the pull request checklist).

## Unreleased

Nothing to do yet.

## From the working name (feedback-relay) to Earful 0.1

Only relevant if you used a build from before the rename. The npm scope is `@earful/*`, the NuGet
packages are `Earful.*`, the element is `<earful-feedback>`, the events are `earful:open` and
`earful:sent`, CSS custom properties start with `--earful-` and environment variables with
`EARFUL_`.
