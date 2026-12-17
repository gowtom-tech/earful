import { type FeedbackNotification, type Logger, type Notifier, notificationFields } from "@earful-dev/core";

export interface SlackNotifierOptions {
  /** The incoming webhook URL (a secret). Unset: notifications are skipped unless `botToken` and `channelId` are set. */
  webhookUrl?: string;
  /** Slack Bot User OAuth token (`xoxb-...`) with `chat:write` and `files:write` scopes. */
  botToken?: string;
  /** Slack channel ID (`C...`) when using `botToken`. */
  channelId?: string;
  /** Base URL for the Slack API. Defaults to `"https://slack.com/api"`. Trailing slashes are stripped. */
  apiBaseUrl?: string;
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

/** Block Kit body for a Slack message. */
export function buildSlackPayload(n: FeedbackNotification, options?: { filesAttached?: boolean }) {
  const filesNote =
    options?.filesAttached || n.files.length === 0 ? n.filesNote : `${n.files.length} not shown here (Slack webhooks cannot carry files)`;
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

interface SlackFile {
  id: string;
  title: string;
}

/** Posts the initial message via `chat.postMessage`. Returns the thread timestamp if successful. */
async function postBotMessage(
  n: FeedbackNotification,
  options: Required<Pick<SlackNotifierOptions, "botToken" | "channelId" | "apiBaseUrl">> & {
    fetch: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<string | undefined> {
  const url = `${options.apiBaseUrl}/chat.postMessage`;
  const res = await options.fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.botToken}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({ channel: options.channelId, ...buildSlackPayload(n, { filesAttached: true }) }),
    signal: options.signal,
  });
  const data = await res.json();
  if (!res.ok || data?.ok !== true) {
    throw new Error(`chat.postMessage failed: ${data?.error ?? res.status}`);
  }
  return typeof data.ts === "string" ? data.ts : undefined;
}

/** Uploads a single file via the external upload flow. Returns the file ID if successful. */
async function uploadSlackFile(
  file: FeedbackNotification["files"][number],
  options: Required<Pick<SlackNotifierOptions, "botToken" | "apiBaseUrl">> & { fetch: typeof fetch; signal?: AbortSignal },
): Promise<string | undefined> {
  const url = `${options.apiBaseUrl}/files.getUploadURLExternal`;
  const res = await options.fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.botToken}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ filename: file.name, length: String(file.bytes.byteLength) }).toString(),
    signal: options.signal,
  });
  const data = await res.json();
  if (!res.ok || data?.ok !== true || typeof data.upload_url !== "string" || typeof data.file_id !== "string") {
    throw new Error(`files.getUploadURLExternal failed: ${data?.error ?? res.status}`);
  }

  const uploadRes = await options.fetch(data.upload_url, {
    method: "POST",
    headers: { "content-type": file.contentType },
    body: file.bytes as BodyInit,
    signal: options.signal,
  });
  if (!uploadRes.ok) {
    throw new Error(`file upload failed: ${uploadRes.status}`);
  }

  return data.file_id;
}

/** Completes the upload via `files.completeUploadExternal`. */
async function completeSlackUploads(
  files: SlackFile[],
  channelId: string,
  threadTs: string | undefined,
  options: Required<Pick<SlackNotifierOptions, "botToken" | "apiBaseUrl">> & { fetch: typeof fetch; signal?: AbortSignal },
): Promise<void> {
  const url = `${options.apiBaseUrl}/files.completeUploadExternal`;
  const body = {
    files,
    channel_id: channelId,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  };
  const res = await options.fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.botToken}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });
  const data = await res.json();
  if (!res.ok || data?.ok !== true) {
    throw new Error(`files.completeUploadExternal failed: ${data?.error ?? res.status}`);
  }
}

/** Notifies via the Slack Bot API (message + file uploads). */
async function notifyBot(
  n: FeedbackNotification,
  options: Required<Pick<SlackNotifierOptions, "botToken" | "channelId" | "apiBaseUrl">> & {
    fetch: typeof fetch;
    logger: Logger;
    signal?: AbortSignal;
  },
): Promise<void> {
  try {
    const threadTs = await postBotMessage(n, options);
    if (n.files.length === 0) return;

    const uploaded: SlackFile[] = [];
    for (const file of n.files) {
      try {
        const id = await uploadSlackFile(file, options);
        if (id) uploaded.push({ id, title: file.name });
      } catch (error) {
        options.logger.warn("slack file upload failed", { reportId: n.reportId, error: String(error) });
      }
    }

    if (uploaded.length > 0) {
      await completeSlackUploads(uploaded, options.channelId, threadTs, options);
    }
  } catch (error) {
    options.logger.warn("slack bot notification failed", { reportId: n.reportId, error: String(error) });
  }
}

/** Notifies via the incoming webhook. */
async function notifyWebhook(
  n: FeedbackNotification,
  options: Required<Pick<SlackNotifierOptions, "webhookUrl">> & { fetch: typeof fetch; logger: Logger; signal?: AbortSignal },
): Promise<void> {
  try {
    const res = await options.fetch(options.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildSlackPayload(n)),
      signal: options.signal,
    });
    if (!res.ok) options.logger.warn("slack refused the notification", { reportId: n.reportId, status: res.status });
  } catch (error) {
    options.logger.warn("slack notification could not be sent", { reportId: n.reportId, error: String(error) });
  }
}

/**
 * Posts each report to a Slack channel through an incoming webhook or the Slack Bot API. A small example of a notifier:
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
    const fetchFn = this.#options.fetch ?? fetch;
    const botToken = this.#options.botToken?.trim();
    const channelId = this.#options.channelId?.trim();
    const webhookUrl = this.#options.webhookUrl?.trim();
    const apiBaseUrl = (this.#options.apiBaseUrl ?? "https://slack.com/api").replace(/\/+$/, "");

    if (botToken && channelId) {
      await notifyBot(n, { botToken, channelId, apiBaseUrl, fetch: fetchFn, logger, signal });
    } else if (webhookUrl) {
      await notifyWebhook(n, { webhookUrl, fetch: fetchFn, logger, signal });
    }
  }
}
