# Code quality

What the build and the hooks enforce, so that neither a reviewer nor an agent's supervisor has to.
Everything here runs on every commit (pre-commit hook), push (`scripts/agent-check`, from the
pre-push hook), Pi job (the runner calls `scripts/agent-check` after the job's own check and hands any
failure back to the agent) and CI.

## Complexity

One limit in all three languages: **15 per function or method**.

| Language | Rule | Where |
|---|---|---|
| TypeScript, JavaScript | Biome `noExcessiveCognitiveComplexity` (cognitive complexity) | `biome.json`, `pnpm lint` |
| C# | `CA1502` (cyclomatic complexity) | `dotnet/.editorconfig`, `dotnet/CodeMetricsConfig.txt`, `dotnet build` |
| Java | PMD `CognitiveComplexity` and `CyclomaticComplexity`, plus NPath 200 and 60 statements | `java/config/pmd.xml`, `./gradlew build` |

Code written before the limits came in (2026-11-11) is listed as **known debt**: in `biome.json`
(`overrides`, as warnings) and `dotnet/.editorconfig` (`suggestion`). It is reported, not
enforced. Nothing may be added to those lists; a file comes off when it is split, and then the
limit holds there too.

Split a function by what it does, one named function per step, chunk type or case, not by
cutting it at an arbitrary line. The golden files and fuzz tests guard the parsers while you do.

## Duplication

`pnpm quality` (`scripts/check-duplication.mjs`, with [jscpd](https://github.com/kucherenko/jscpd))
fails on a **new copy inside one bounded context**: a clone of 70 or more tokens, also with names
changed, whose two copies are in the same npm package, .NET project, Java module or tool folder.
Inside one context a copy is a missing function: extract it.

Copies **across** contexts are reported but never fail. Separate packages, adapters and languages
keep their own code on purpose, so that each can change, ship and be read on its own; sharing
would couple them. The TypeScript, .NET and Java implementations repeat each other by design, and
the contract tests keep them in step.

`quality/duplication-baseline.json` lists the in-context clones that were there when the gate came
in, each with its reason. It shrinks with `--update` and grows only with
`--accept "<why the copies must stay apart>"`, which reviewers see in the diff.

## Java

`./gradlew build` also fails on Error Prone's bug patterns, NullAway (every type in a `@NullMarked`
package is non-null unless marked `@Nullable`), the PMD best-practice and error-prone rule sets,
Spotless formatting and Javadoc errors. `-Pearful.fast` skips Error Prone and PMD while you
iterate; run the full build before you push.

## .NET

Warnings are errors, with the `latest-recommended` analyzers; `dotnet/.editorconfig` lists each
rule turned off, with its reason.
