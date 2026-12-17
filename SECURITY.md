# Security policy

Earful handles what your visitors type and the screenshots and recordings they attach, so security
reports get priority over everything else.

## Supported versions

| Package | Supported |
|---|---|
| Each `@earful-dev/*` npm package | The latest minor release (0.x) |
| `Earful.*` NuGet packages | The latest minor release (0.x) |
| `dev.earful` Java modules ([java/](java/README.md)) | The latest minor release (0.x) |

From 1.0, the latest minor of the current major, and the previous major for six months after a new
major is released.

## Reporting a vulnerability

Please **do not open a public issue, discussion or pull request.**

Report it through GitHub
[private vulnerability reporting](https://github.com/gowtom-tech/earful/security/advisories/new)
("Report a vulnerability" under the Security tab). It is the only channel: the report, our replies
and the fix stay private between you and the maintainers until the advisory is published. There is
no security email address.

Include what you found, how to reproduce it, the versions affected and the impact you expect.

## What happens next

| Step | Target |
|---|---|
| We acknowledge your report | 3 working days |
| We confirm or rule out the problem, and tell you our plan | 10 working days |
| A fix is released | Agreed with you; 90 days at most |

Fixes are released as patch versions of every supported line. We publish a GitHub security advisory
(with a CVE where it applies), credit you unless you would rather not be named, and agree the
disclosure date with you. Please give us that time before talking about it in public.

## In scope

Anything that would let a visitor or a third party: read other people's reports or files; make a
notifier ping people or render attacker-controlled markup; store a file type other than the allowed
pictures and videos; get metadata (EXIF, GPS, location boxes) or data appended after a file's end
past the sanitizer, or a file declaring more than the dimension limits past the checks
([docs/attachment-security.md](docs/attachment-security.md)); get a file that failed the virus scan
stored or forwarded without a `dangerously*` setting; bypass size or rate limits enough to exhaust a
server; or learn a reply email from a notification.

Out of scope: problems that need an attacker who already controls the host application or its
configuration, and denial of service by sheer traffic volume against a server with rate limiting
turned off.

The defaults are described in [docs/privacy.md](docs/privacy.md).

## How releases are protected

Once publishing is switched on (see [docs/oss-practices.md](docs/oss-practices.md)), npm packages are
published from CI with [npm provenance](https://docs.npmjs.com/generating-provenance-statements),
NuGet packages carry GitHub build attestations, and each release has a CycloneDX SBOM attached.
Workflows use pinned actions and least-privilege tokens.
