import { type FeedbackNotification, type Logger, type Notifier, notificationFields } from "@earful/core";

export interface DiscordNotifierOptions {
  /** The channel's webhook URL. A secret: read it from the environment. Unset: notifications are skipped. */
  webhookUrl: string | undefined;
  /** Ping @everyone with each report. The ping is always this fixed text, never visitor text. Default false. */
  mentionEveryone?: boolean;
  /** Overrides the webhook's display name. */
  username?: string;
  /** Embed colour per category (0xRRGGBB). */
  colors?: Record<string, number>;
  /** Colour for categories not in `colors`. */
  defaultColor?: number;
  /** Title prefix per category. */
  emoji?: Record<string, string>;
  /** Longest wait honoured when Discord answers 429 before the text-only retry. Default 5000 ms. */
  maxRetryWaitMs?: number;
  /** For tests, or to route through a proxy. */
  fetch?: typeof fetch;
  logger?: Logger;
}

const LIMITS = { title: 256, description: 4000, fieldName: 256, fieldValue: 1024, fields: 25, footer: 2048, username: 80 };
const DEFAULT_COLORS: Record<string, number> = { bug: 0xef4444, idea: 0xf59e0b, other: 0x71717a };
const DEFAULT_EMOJI: Record<string, string> = { bug: "🐛", idea: "💡", other: "💬" };

const cap = (value: string, max: number) => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);
const blank = (value: string | null | undefined) => (value?.trim() ? value : "-");

/**
 * The webhook body (also the `payload_json` part of an upload): the optional fixed "@everyone" as
 * the only plain content, and one embed holding everything else, each part capped at Discord's
 * limits. Discord acts on mentions in `content`, never inside embeds, and `allowed_mentions` is
 * always explicit, so visitor text can never ping anyone.
 */
export function buildDiscordPayload(
  n: FeedbackNotification,
  options: Omit<DiscordNotifierOptions, "webhookUrl" | "fetch" | "logger"> = {},
) {
  const emoji = (options.emoji ?? DEFAULT_EMOJI)[n.category];
  const colors = options.colors ?? DEFAULT_COLORS;
  const image = n.files.find((f) => f.isImage);
  const embed: Record<string, unknown> = {
    title: cap(`${emoji ? `${emoji} ` : ""}${n.title}`, LIMITS.title),
    description: cap(n.message, LIMITS.description),
    color: colors[n.category] ?? options.defaultColor ?? 0x71717a,
    fields: notificationFields(n)
      .slice(0, LIMITS.fields)
      .map(([name, value]) => ({ name: cap(blank(name), LIMITS.fieldName), value: cap(blank(value), LIMITS.fieldValue), inline: true })),
    timestamp: n.createdAt.toISOString(),
    footer: { text: cap(`#${n.shortRef}`, LIMITS.footer) },
    // The first picture shows inside the embed; every file is also listed under the post.
    ...(image ? { image: { url: `attachment://${image.name}` } } : {}),
  };
  return {
    ...(options.mentionEveryone
      ? { content: "@everyone", allowed_mentions: { parse: ["everyone"] } }
      : { allowed_mentions: { parse: [] } }),
    ...(options.username?.trim() ? { username: cap(options.username, LIMITS.username) } : {}),
    embeds: [embed],
    ...(n.files.length > 0 ? { attachments: n.files.map((f, i) => ({ id: i, filename: f.name })) } : {}),
  };
}

/**
 * Posts each report to a Discord channel. Never throws: an unset URL, Discord being down or a
 * refused upload all log a warning, because the report is already stored. If the upload with files
 * fails for any reason, the text is posted alone and says the files were not shown.
 */
export class DiscordNotifier implements Notifier {
  readonly name = "discord";
  readonly #options: DiscordNotifierOptions;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;

  constructor(options: DiscordNotifierOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#logger = options.logger ?? console;
  }

  async notify(n: FeedbackNotification, signal?: AbortSignal): Promise<void> {
    const webhook = this.#options.webhookUrl?.trim();
    if (!webhook) {
      this.#logger.info("discord notification skipped (no webhook URL)", { reportId: n.reportId });
      return;
    }
    // ?wait=true: Discord answers with the created message, so the log can say whether files and ping landed.
    const url = `${webhook}${webhook.includes("?") ? "&" : "?"}wait=true`;
    try {
      if (n.files.length === 0) {
        await this.#postJson(url, n, signal);
        return;
      }

      let retryAfterMs: number | null = null;
      try {
        const res = await this.#fetch(url, { method: "POST", body: this.#form(n), signal });
        if (res.ok) {
          await this.#logDelivery(res, n);
          return;
        }
        this.#logger.warn("discord refused the upload; posting the text alone", { reportId: n.reportId, status: res.status });
        if (res.status === 429) retryAfterMs = Number(res.headers.get("retry-after") ?? 1) * 1000 || 1000;
      } catch (error) {
        if (signal?.aborted) throw error;
        this.#logger.warn("discord upload failed; posting the text alone", { reportId: n.reportId, error: String(error) });
      }

      if (retryAfterMs !== null) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(retryAfterMs, this.#options.maxRetryWaitMs ?? 5000)));
      }
      const textOnly: FeedbackNotification = {
        ...n,
        files: [],
        filesNote: `${n.filesNote ? `${n.filesNote}; ` : ""}not shown here (the upload to Discord failed)`,
      };
      await this.#postJson(url, textOnly, signal);
    } catch (error) {
      this.#logger.warn("discord notification could not be sent", { reportId: n.reportId, error: String(error) });
    }
  }

  #form(n: FeedbackNotification): FormData {
    const form = new FormData();
    form.append("payload_json", new Blob([JSON.stringify(buildDiscordPayload(n, this.#options))], { type: "application/json" }));
    n.files.forEach((file, i) => {
      form.append(`files[${i}]`, new Blob([file.bytes as BlobPart], { type: file.contentType }), file.name);
    });
    return form;
  }

  async #postJson(url: string, n: FeedbackNotification, signal?: AbortSignal): Promise<void> {
    const res = await this.#fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildDiscordPayload(n, this.#options)),
      signal,
    });
    if (!res.ok) {
      this.#logger.warn("discord refused the notification", { reportId: n.reportId, status: res.status });
      return;
    }
    await this.#logDelivery(res, n);
  }

  /** Checks Discord's echo of the message: files attached and the ping parsed, when expected. */
  async #logDelivery(res: Response, n: FeedbackNotification): Promise<void> {
    const echoed = await res.text().catch(() => "");
    // A file the embed shows (attachment://…) leaves the attachment list for the embed's image, on
    // Discord's CDN, so either place counts.
    const attached =
      n.files.length === 0 ||
      echoed.includes('"attachments":[{') ||
      echoed.includes('"image":{"url":"https://cdn.discordapp.com/attachments/');
    const pinged = !this.#options.mentionEveryone || echoed.includes('"mention_everyone":true');
    if (attached && pinged) this.#logger.info("discord notification delivered", { reportId: n.reportId });
    else this.#logger.warn("discord notification incomplete", { reportId: n.reportId, attached, pinged });
  }
}
