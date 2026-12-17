# @earful-dev/react

React wrapper for the Earful widget. Works in Next.js (client component). Provides the `<Earful>`
component and `useOpenFeedback` hook, exposing all widget options as React props.

```sh
npm install @earful-dev/react react
```

```tsx
import { Earful } from "@earful-dev/react";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <Earful endpoint="/api/feedback" />
      </body>
    </html>
  );
}
```

Props mirror the element attributes: `endpoint`, `page`, `disableCapture`, `maxRecordingSeconds`,
`modal`, `strings`, `categories`, `limits`, `requestInit`, `fetcher`, `challenge`, `onSent`,
`onCaptureChange`, `onClose`, `style` and `className`. The `challenge` prop accepts a function
that returns a token string, null or undefined (an empty token or throw sends without one).
`onSent` receives the report id when the server accepts it; `onCaptureChange` reports capture
state transitions; `onClose` fires when the form closes.

`limits` lowers the upload limits the widget checks before sending, over the defaults. Keep them
no higher than your server's, and lower both when a proxy caps request bodies, so visitors hear
about it before they send. Behind Vercel's 4.5 MB cap, for example:

```tsx
<Earful endpoint="/api/feedback" limits={{ maxImageBytes: 3_000_000, maxVideoBytes: 3_500_000, maxTotalFileBytes: 3_900_000 }} />
```

`useOpenFeedback()` returns the `openFeedback` function, so you can open the widget from any
child component. The component registers the web element in an effect so server rendering
only emits the inert `<earful-feedback>` tag.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/react/CHANGELOG.md).
