# @earful-dev/slack

Slack notifier for Earful. Posts each report as a Block Kit message with the title, message, and
fields. Supports both incoming webhooks (text only) and the Slack Bot API (with file uploads).

```sh
npm install @earful-dev/core @earful-dev/slack
```

## Incoming webhook (text only)

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { SlackNotifier } from "@earful-dev/slack";

export const POST = createFeedbackHandler({
  store,
  notifiers: [new SlackNotifier({ webhookUrl: process.env.FEEDBACK_SLACK_WEBHOOK_URL })],
});
```

## Bot API (with file uploads)

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { SlackNotifier } from "@earful-dev/slack";

export const POST = createFeedbackHandler({
  store,
  notifiers: [
    new SlackNotifier({
      botToken: process.env.SLACK_BOT_TOKEN, // xoxb-... with chat:write and files:write
      channelId: process.env.SLACK_CHANNEL_ID, // C...
    }),
  ],
});
```

The message uses Block Kit with a header, section for the message, and field sections capped at
Slack's limits. Visitor text is escaped (`&`, `<`, `>`) so it cannot produce links or mentions;
`escapeSlack` is exported for your own use. When files exist and you use an incoming webhook, a
note in the fields says how many could not be shown. The Bot API mode uploads files when the
`files:write` scope is available.

A small example of a notifier: the whole contract is `name` plus `notify`, and `notify` should
never throw. An unset `webhookUrl` and unset `botToken`+`channelId` skip notifications.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/slack/CHANGELOG.md).
