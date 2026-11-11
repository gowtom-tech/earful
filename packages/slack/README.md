# @earful/slack

Slack incoming-webhook notifier for Earful. Posts each report as a Block Kit message with the
title, message, and fields. Text only: Slack incoming webhooks cannot carry files.

```sh
npm install @earful/core @earful/slack
```

```ts
import { createFeedbackHandler } from "@earful/core";
import { SlackNotifier } from "@earful/slack";

export const POST = createFeedbackHandler({
  store,
  notifiers: [new SlackNotifier({ webhookUrl: process.env.FEEDBACK_SLACK_WEBHOOK_URL })],
});
```

The message uses Block Kit with a header, section for the message, and field sections capped at
Slack's limits. Visitor text is escaped (`&`, `<`, `>`) so it cannot produce links or mentions;
`escapeSlack` is exported for your own use. When files exist, a note in the fields says how many
could not be shown.

A small example of a notifier: the whole contract is `name` plus `notify`, and `notify` should
never throw. An unset `webhookUrl` skips notifications.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md).
