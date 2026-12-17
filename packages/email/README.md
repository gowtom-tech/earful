# @earful-dev/email

Email notifier for Earful. Emails each report to the team's inbox, with the subject line, plain
text body and optional file attachments. Bring your own sender: no dependencies.

```sh
npm install @earful-dev/core @earful-dev/email
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { EmailNotifier } from "@earful-dev/email";
import nodemailer from "nodemailer";

const transport = nodemailer.createTransport(process.env.SMTP_URL);

export const POST = createFeedbackHandler({
  store,
  notifiers: [
    new EmailNotifier({
      to: "team@example.com",
      send: (mail) => transport.sendMail({ ...mail, attachments: mail.attachments.map((a) => ({ ...a, content: Buffer.from(a.content) })) }),
    }),
  ],
});
```

Like every notifier it never receives the visitor's reply address, so it cannot set Reply-To:
replying happens from the stored report, on purpose. Files are attached by default
(`attachFiles: true`); set it to `false` to send the text body only, for instance when your
provider's size limit is lower than Earful's 9.5 MB.

The `send` function receives a `FeedbackEmail` object with `to`, `subject`, `text` and
`attachments` (each with `filename`, `contentType`, `content`). Works with nodemailer, Resend,
SES wrappers or any transport that accepts this shape.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/email/CHANGELOG.md).
