import { type FeedbackNotification, type Logger, type Notifier, notificationFields } from "@earful/core";

export interface SlackNotifierOptions {
  /** The incoming webhook URL (a secret). Unset: notifications are skipped. */
  webhookUrl: string | undefined;
  fetch?: typeof fetch;
  logger?: Logger;
}

/** Slack treats `<...>` as links and mentions (`<!channel>`); escaping &, < and > makes visitor text inert. */
export const escapeSlack = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Cut to `max` code units with an ellipsis, never between the two halves of a surrogate pair. */
function cap(value: string, max: number): string {
  if (value.length <= max) return value;
  const code = value.charCodeAt(max - 2);
  const end = code >= 0xd800 && code <= 0xdbff ? max - 2 : max - 1;
  return `${value.slice(0, end)}…`;
}

/** Block Kit body for an incoming webhook. Files cannot ride along, so the note says so. */
export function buildSlackPayload(n: FeedbackNotification) {
  const filesNote = n.files.length > 0 ? `${n.files.length} not shown here (Slack webhooks cannot carry files)` : n.filesNote;
  const fields = notificationFields({ ...n, filesNote });
  return {
    text: escapeSlack(n.title),
    blocks: [
      { type: "header", text: { type: "plain_text", text: cap(n.title, 150) } },
      { type: "section", text: { type: "mrkdwn", text: cap(escapeSlack(n.message), 3000), verbatim: true } },
      {
        type: "section",
        fields: fields
          .slice(0, 10)
          .map(([label, value]) => ({ type: "mrkdwn", text: cap(`*${label}*\n${escapeSlack(value)}`, 2000), verbatim: true })),
      },
    ],
  };
}

/**
 * Posts each report to a Slack channel through an incoming webhook. A small example of a notifier:
 * the whole contract is `name` plus `notify`, and `notify` should never throw.
 */
export class SlackNotifier implements Notifier {
  readonly name = "slack";
  readonly #options: SlackNotifierOptions;

  constructor(options: SlackNotifierOptions) {
    this.#options = options;
  }

  async notify(n: FeedbackNotification, signal?: AbortSignal): Promise<void> {
    const logger = this.#options.logger ?? console;
    const url = this.#options.webhookUrl?.trim();
    if (!url) return;
    try {
      const res = await (this.#options.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildSlackPayload(n)),
        signal,
      });
      if (!res.ok) logger.warn("slack refused the notification", { reportId: n.reportId, status: res.status });
    } catch (error) {
      logger.warn("slack notification could not be sent", { reportId: n.reportId, error: String(error) });
    }
  }
}
