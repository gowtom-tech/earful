# @earful-dev/widget

A framework-free feedback web component: a right-edge tab, bug/idea/other categories, optional
reply email, paste or capture a screenshot, record 30 seconds of screen. Posts to your own
endpoint.

```sh
npm install @earful-dev/widget
```

```html
<earful-feedback endpoint="/api/feedback"></earful-feedback>
<script src="/earful.js"></script> <!-- @earful-dev/widget/earful.js -->
```

Or import the module:

```ts
import { defineEarful, DEFAULT_STRINGS, openFeedback } from "@earful-dev/widget";

defineEarful();
```

The element exposes `strings` for translation or rewording, `categories` to control which
categories appear, `requestInit` for extra headers like CSRF tokens, `fetcher` to replace the
`fetch` call, `modal` to centre the form over a backdrop, `page` to set the reporting page,
and `challenge` for invisible human checks. It emits `earful:sent` (with the report id),
`earful:close` when the form closes, and `earful:capture` when a capture starts or ends.
The `openFeedback()` function opens the widget from anywhere: a menu item, an error page,
a keyboard shortcut.

Attributes: `endpoint` (default `/api/feedback`), `page`, `capture="off"` to hide screenshots and
recording, `max-recording-seconds` (default 30) and `modal`. The widget sends the report as
`multipart/form-data`; the server decides each file's type from its bytes and sanitizes it.

Content Security Policy: the widget needs no `unsafe-inline` or `unsafe-eval`. Its styles are a
constructed stylesheet, so `style-src 'self'` is enough. Where the page requires Trusted Types
(`require-trusted-types-for 'script'`), allow the policy named `earful` (`trusted-types earful`);
it only ever carries the widget's own fixed markup. Screen capture offers a tab or window, never
the whole screen, where the browser supports leaving it out.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/widget/CHANGELOG.md).
