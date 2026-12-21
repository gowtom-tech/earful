# Changelog

@earful/mongodb. Written by Release Please from Conventional Commits; the entries up to 0.2.1 were generated the same way when per-package changelogs began.

## [0.2.9](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.8...mongodb-v0.2.9) (2026-12-21)


### Bug Fixes

* **cli:** randomize MCP untrusted-report fence tags and patch dev dependencies ([#11](https://github.com/gowtom-tech/earful/issues/11)) ([10b0d51](https://github.com/gowtom-tech/earful/commit/10b0d51d23556d8c5c8fc0fb8f21e6fd935c29d4))

## [0.2.8](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.7...mongodb-v0.2.8) (2026-12-19)


### Documentation

* link package changelogs from all npm READMEs ([9d62967](https://github.com/gowtom-tech/earful/commit/9d6296754e6d2d3e3a594aa5971e0e5b3223969a))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful-dev/core bumped to 0.2.8
  * peerDependencies
    * @earful-dev/core bumped to 0.2.8

## [0.2.7](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.6...mongodb-v0.2.7) (2026-11-19)


### Bug Fixes

* **mongodb:** refuse ids that are not strings before they reach a query ([f2edc58](https://github.com/gowtom-tech/earful/commit/f2edc5834f179365c5579863d6707bb5c5f7f871))


### Documentation

* **packages:** a README for every published package, with absolute links that work on npm ([25a69ce](https://github.com/gowtom-tech/earful/commit/25a69ce4167d3643709151f828c5c2e525e749ba))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.7
  * peerDependencies
    * @earful/core bumped to 0.2.7

## [0.2.6](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.5...mongodb-v0.2.6) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.6
  * peerDependencies
    * @earful/core bumped to 0.2.6

## [0.2.5](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.4...mongodb-v0.2.5) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.5
  * peerDependencies
    * @earful/core bumped to 0.2.5

## [0.2.4](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.3...mongodb-v0.2.4) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.4
  * peerDependencies
    * @earful/core bumped to 0.2.4

## [0.2.3](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.2...mongodb-v0.2.3) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.3
  * peerDependencies
    * @earful/core bumped to 0.2.3

## [0.2.2](https://github.com/gowtom-tech/earful/compare/mongodb-v0.2.1...mongodb-v0.2.2) (2026-11-10)


### Features

* in_progress and declined statuses, so agents and people can record decisions ([802168f](https://github.com/gowtom-tech/earful/commit/802168ff5c74e34622c2ac4ed397cedaa68b05ea))
* purgeDelivered removes deliveries delivered before a cutoff (experimental) ([4f30b7f](https://github.com/gowtom-tech/earful/commit/4f30b7f2697d89510fbbff02af29060ed4a73341))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.2
  * peerDependencies
    * @earful/core bumped to 0.2.2

## [0.2.1](https://github.com/gowtom-tech/earful/compare/v0.2.0...v0.2.1) (2026-11-09)

No user-facing changes in this package: released in step with the other packages.

## [0.2.0](https://github.com/gowtom-tech/earful/compare/v0.1.0...v0.2.0) (2026-11-09)

Between 0.1.0 and 0.2.0, prerelease snapshots (`0.1.1-cl.N` for ChooseLocal, `0.1.1-algo.N` for Algomancer) were vendored into those apps. They were not releases; their changes are listed here.

### Features

* **mongodb:** event outbox embedded in the report document (experimental) ([ea556fd](https://github.com/gowtom-tech/earful/commit/ea556fd209bf6d863eac4ac65cf40bff3b4bea10))


### Bug Fixes

* **events:** lease tokens, and no publish that could outlast its lease ([099d843](https://github.com/gowtom-tech/earful/commit/099d843c746715e6ef8310ca446abac6b0225be3))
* **mongodb:** a retried anonymizeReporter still scrubs the reporter's waiting events ([3017d73](https://github.com/gowtom-tech/earful/commit/3017d7325e146da9aaa6d839aba9aace8530eff8))

## 0.1.0 (2026-11-07)

### ⚠ BREAKING CHANGES

* every package, namespace, element, event, CSS property and environment variable was renamed from feedback-relay to Earful. No version had been published under the old names.

### Features

* Discord, Slack and email notifiers; PostgreSQL, MongoDB, S3 and Azure Blob stores ([35ac8ef](https://github.com/gowtom-tech/earful/commit/35ac8ef24c8a15701d7b531e974a789fc9ba7eff))


### Code Refactoring

* rename the project to Earful ([ad53675](https://github.com/gowtom-tech/earful/commit/ad53675fc1c6c58dfd7d78e19d7520cf1d75f3c0))
