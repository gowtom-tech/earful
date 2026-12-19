# Changelog

@earful/widget. Written by Release Please from Conventional Commits; the entries up to 0.2.1 were generated the same way when per-package changelogs began.

## [0.2.8](https://github.com/gowtom-tech/earful/compare/widget-v0.2.7...widget-v0.2.8) (2026-12-19)


### Features

* **widget:** add opt-in @earful/widget/diagnostics with scrubbed errors and OTel traceparent ([bf80c25](https://github.com/gowtom-tech/earful/commit/bf80c25861499adafde324eb1f4ed4057b50ff10))


### Bug Fixes

* **widget:** center the feedback panel on narrow phone viewports ([d4418a1](https://github.com/gowtom-tech/earful/commit/d4418a13efa8f25809e9c618b76cf62602bc88fc))


### Documentation

* link package changelogs from all npm READMEs ([9d62967](https://github.com/gowtom-tech/earful/commit/9d6296754e6d2d3e3a594aa5971e0e5b3223969a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful-dev/core bumped to 0.2.8

## [0.2.7](https://github.com/gowtom-tech/earful/compare/widget-v0.2.6...widget-v0.2.7) (2026-11-19)


### Features

* **react:** a limits prop, so the widget checks the same upload limits as the server ([c3a55cd](https://github.com/gowtom-tech/earful/commit/c3a55cd1917e58c6e9108513302a3ec9e7cea83d))


### Bug Fixes

* **widget:** keep working under a strict CSP and Trusted Types ([3ddfc19](https://github.com/gowtom-tech/earful/commit/3ddfc19cbd3c46ddd50be7c9bb65f0ddc532ca38))
* **widget:** offer a tab or window to capture, never the whole screen ([ace2f4e](https://github.com/gowtom-tech/earful/commit/ace2f4e456a57e3921ed109e882d4319a892d3cf))


### Documentation

* **packages:** a README for every published package, with absolute links that work on npm ([25a69ce](https://github.com/gowtom-tech/earful/commit/25a69ce4167d3643709151f828c5c2e525e749ba))
* **widget:** the Content Security Policy the widget needs ([86ebd6a](https://github.com/gowtom-tech/earful/commit/86ebd6af58be671e1bb85d0b5443e9d99f27a7ee))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/core bumped to 0.2.7

## [0.2.6](https://github.com/gowtom-tech/earful/compare/widget-v0.2.5...widget-v0.2.6) (2026-11-11)


### Features

* **widget:** a honeypot field people never see, and an optional human-check token before each send ([96c6972](https://github.com/gowtom-tech/earful/commit/96c69724389384d791c09a4e0ddd46dbd953427e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/core bumped to 0.2.6

## [0.2.5](https://github.com/gowtom-tech/earful/compare/widget-v0.2.4...widget-v0.2.5) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/core bumped to 0.2.5

## [0.2.4](https://github.com/gowtom-tech/earful/compare/widget-v0.2.3...widget-v0.2.4) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/core bumped to 0.2.4

## [0.2.3](https://github.com/gowtom-tech/earful/compare/widget-v0.2.2...widget-v0.2.3) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/core bumped to 0.2.3

## [0.2.2](https://github.com/gowtom-tech/earful/compare/widget-v0.2.1...widget-v0.2.2) (2026-11-10)


### Features

* **widget:** an earful:close event, and onClose in React, each time the form closes ([86a23a0](https://github.com/gowtom-tech/earful/commit/86a23a0f4a0773ead9d218fcf64907c5acb94164))


### Bug Fixes

* **widget:** declare types for the earful.js export ([59e1ea7](https://github.com/gowtom-tech/earful/commit/59e1ea720f1f9176ee34875f55493a5a546439ef))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @earful/core bumped to 0.2.2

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
