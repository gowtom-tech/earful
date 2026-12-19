# Changelog

@earful/postgres. Written by Release Please from Conventional Commits; the entries up to 0.2.1 were generated the same way when per-package changelogs began.

## [0.2.8](https://github.com/gowtom-tech/earful/compare/postgres-v0.2.7...postgres-v0.2.8) (2026-12-19)


### Documentation

* link package changelogs from all npm READMEs ([9d62967](https://github.com/gowtom-tech/earful/commit/9d6296754e6d2d3e3a594aa5971e0e5b3223969a))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful-dev/core bumped to 0.2.8
  * peerDependencies
    * @earful-dev/core bumped to 0.2.8

## [0.2.7](https://github.com/gowtom-tech/earful/compare/postgres-v0.2.6...postgres-v0.2.7) (2026-11-19)


### Documentation

* **packages:** a README for every published package, with absolute links that work on npm ([25a69ce](https://github.com/gowtom-tech/earful/commit/25a69ce4167d3643709151f828c5c2e525e749ba))


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.7
  * peerDependencies
    * @earful/core bumped to 0.2.7

## [0.2.6](https://github.com/gowtom-tech/earful/compare/postgres-v0.2.5...postgres-v0.2.6) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.6
  * peerDependencies
    * @earful/core bumped to 0.2.6

## [0.2.5](https://github.com/gowtom-tech/earful/compare/postgres-v0.2.4...postgres-v0.2.5) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.5
  * peerDependencies
    * @earful/core bumped to 0.2.5

## [0.2.4](https://github.com/gowtom-tech/earful/compare/postgres-v0.2.3...postgres-v0.2.4) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.4
  * peerDependencies
    * @earful/core bumped to 0.2.4

## [0.2.3](https://github.com/gowtom-tech/earful/compare/postgres-v0.2.2...postgres-v0.2.3) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @earful/core bumped to 0.2.3
  * peerDependencies
    * @earful/core bumped to 0.2.3

## [0.2.2](https://github.com/gowtom-tech/earful/compare/postgres-v0.2.1...postgres-v0.2.2) (2026-11-10)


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

* **postgres:** anonymizeReporter can delete the files in the same statement ([35c906b](https://github.com/gowtom-tech/earful/commit/35c906b2d7f67ea9de23b445861bc08e027edad1))
* **postgres:** event outbox in a feedback_outbox table (experimental) ([443ecac](https://github.com/gowtom-tech/earful/commit/443ecacd052e58fd362853741691a7d9b649520b))
* **postgres:** fromPostgresJs, so the stores share a postgres.js pool ([bb4c6b0](https://github.com/gowtom-tech/earful/commit/bb4c6b024161ad8e0262664aacffd062928d5128))


### Bug Fixes

* **events:** lease tokens, and no publish that could outlast its lease ([099d843](https://github.com/gowtom-tech/earful/commit/099d843c746715e6ef8310ca446abac6b0225be3))
* **postgres:** a retried anonymizeReporter still scrubs the reporter's waiting events ([5008caf](https://github.com/gowtom-tech/earful/commit/5008caf9a5ffd0ae57c91e184aeda4d23c6ff949))
* **postgres:** fromPostgresJs works with the client Drizzle hands out ([1257ef2](https://github.com/gowtom-tech/earful/commit/1257ef2f21d8de006e535d045b04c0f8a08b49c2))
* **postgres:** setStatus and anonymizeReporter work without the events migration ([286acd9](https://github.com/gowtom-tech/earful/commit/286acd9eb6cfa04b750375fb805f1360d8d553b7))
* **postgres:** store the file list as a JSON array through postgres.js ([cf50a14](https://github.com/gowtom-tech/earful/commit/cf50a148470a6f438b8820d29d1c1e4a46fc2a3f))

## 0.1.0 (2026-11-07)

### ⚠ BREAKING CHANGES

* every package, namespace, element, event, CSS property and environment variable was renamed from feedback-relay to Earful. No version had been published under the old names.

### Features

* Discord, Slack and email notifiers; PostgreSQL, MongoDB, S3 and Azure Blob stores ([35ac8ef](https://github.com/gowtom-tech/earful/commit/35ac8ef24c8a15701d7b531e974a789fc9ba7eff))


### Code Refactoring

* rename the project to Earful ([ad53675](https://github.com/gowtom-tech/earful/commit/ad53675fc1c6c58dfd7d78e19d7520cf1d75f3c0))
