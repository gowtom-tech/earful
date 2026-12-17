# @earful-dev/discord

Discord webhook notifier for Earful. Posts each report as a rich embed with the message,
category-coloured, fields, timestamp, file attachments and an optional fixed `@everyone` ping.
Visitor text can never trigger mentions because Discord ignores them inside embeds.

```sh
npm install @earful-dev/core @earful-dev/discord
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { DiscordNotifier } from "@earful-dev/discord";

export const POST = createFeedbackHandler({
  store,
  notifiers: [new DiscordNotifier({ webhookUrl: process.env.FEEDBACK_DISCORD_WEBHOOK_URL })],
});
```

The embed includes the first image inside the embed body and lists every file below the post.
If the upload with files fails for any reason, the text is posted alone and says the files
were not shown. A 429 from Discord is honoured for up to `maxRetryWaitMs` (default 5000 ms)
before retrying with the text-only message.

The ping is always the fixed text `@everyone`, never visitor text. Set `colors` and `defaultColor`
(embed colours) and `emoji`, per category. Set `username` to override the webhook's display name.
An unset `webhookUrl` skips notifications.

See [the README](https://github.com/gowtom-tech/earful/blob/main/README.md) and [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/discord/CHANGELOG.md).
