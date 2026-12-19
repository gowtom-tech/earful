# Changelog

@earful/react. Written by Release Please from Conventional Commits; the entries up to 0.2.1 were generated the same way when per-package changelogs began.

## [0.2.8](https://github.com/gowtom-tech/earful/compare/react-v0.2.7...react-v0.2.8) (2026-12-19)


### Documentation

* link package changelogs from all npm READMEs ([9d62967](https://github.com/gowtom-tech/earful/commit/9d6296754e6d2d3e3a594aa5971e0e5b3223969a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful-dev/widget bumped to 0.2.8

## [0.2.7](https://github.com/gowtom-tech/earful/compare/react-v0.2.6...react-v0.2.7) (2026-11-19)


### Features

* **react:** a limits prop, so the widget checks the same upload limits as the server ([c3a55cd](https://github.com/gowtom-tech/earful/commit/c3a55cd1917e58c6e9108513302a3ec9e7cea83d))


### Documentation

* **packages:** a README for every published package, with absolute links that work on npm ([25a69ce](https://github.com/gowtom-tech/earful/commit/25a69ce4167d3643709151f828c5c2e525e749ba))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/widget bumped to 0.2.7

## [0.2.6](https://github.com/gowtom-tech/earful/compare/react-v0.2.5...react-v0.2.6) (2026-11-11)


### Features

* **widget:** a honeypot field people never see, and an optional human-check token before each send ([96c6972](https://github.com/gowtom-tech/earful/commit/96c69724389384d791c09a4e0ddd46dbd953427e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/widget bumped to 0.2.6

## [0.2.5](https://github.com/gowtom-tech/earful/compare/react-v0.2.4...react-v0.2.5) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/widget bumped to 0.2.5

## [0.2.4](https://github.com/gowtom-tech/earful/compare/react-v0.2.3...react-v0.2.4) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/widget bumped to 0.2.4

## [0.2.3](https://github.com/gowtom-tech/earful/compare/react-v0.2.2...react-v0.2.3) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/widget bumped to 0.2.3

## [0.2.2](https://github.com/gowtom-tech/earful/compare/react-v0.2.1...react-v0.2.2) (2026-11-10)


### Features

* **widget:** an earful:close event, and onClose in React, each time the form closes ([86a23a0](https://github.com/gowtom-tech/earful/commit/86a23a0f4a0773ead9d218fcf64907c5acb94164))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/widget bumped to 0.2.2

## [0.2.1](https://github.com/gowtom-tech/earful/compare/v0.2.0...v0.2.1) (2026-11-09)

No user-facing changes in this package: released in step with the other packages.

## [0.2.0](https://github.com/gowtom-tech/earful/compare/v0.1.0...v0.2.0) (2026-11-09)

Between 0.1.0 and 0.2.0, prerelease snapshots (`0.1.1-cl.N` for ChooseLocal, `0.1.1-algo.N` for Algomancer) were vendored into those apps. They were not releases; their changes are listed here.

### Features

* **widget:** a modal form and per-category placeholders ([897059d](https://github.com/gowtom-tech/earful/commit/897059da23dfea2a1dc55b8758376b00ef718179))
* **widget:** say that leaving the page ends a recording, and guard against it ([7077e67](https://github.com/gowtom-tech/earful/commit/7077e67030419ca7d4a76651da16dc16127b82cd))
* **widget:** send the words alone when the server is too busy for files ([d2a5e3f](https://github.com/gowtom-tech/earful/commit/d2a5e3f1626b58178f9a51b11ad5218300acd036))


### Bug Fixes

* **widget:** importing the widget on the server no longer throws ([79b0292](https://github.com/gowtom-tech/earful/commit/79b02929251f9d5ee2aecabf4ffcfa3c6b10d2d8))

## 0.1.0 (2026-11-07)

### ⚠ BREAKING CHANGES

* every package, namespace, element, event, CSS property and environment variable was renamed from feedback-relay to Earful. No version had been published under the old names.

### Features

* **widget:** web component, React wrapper, example server and browser tests ([ad056ba](https://github.com/gowtom-tech/earful/commit/ad056ba2bf5b241716551c597d3d4f6bff6c0243))


### Code Refactoring

* rename the project to Earful ([ad53675](https://github.com/gowtom-tech/earful/commit/ad53675fc1c6c58dfd7d78e19d7520cf1d75f3c0))
