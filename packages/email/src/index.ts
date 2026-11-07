import { type FeedbackNotification, type Logger, type Notifier, renderText } from "@feedback-relay/core";

/** One email, in the shape most senders take (nodemailer's sendMail, Resend, SES wrappers...). */
export interface FeedbackEmail {
  to: string | string[];
  from?: string;
  subject: string;
  text: string;
  attachments: { filename: string; contentType: string; content: Uint8Array }[];
}

export interface EmailNotifierOptions {
  /** The team's inbox. */
  to: string | string[];
  from?: string;
  /** Sends the email. Bring your own transport; this package has no dependencies. */
  send: (email: FeedbackEmail) => Promise<unknown>;
  /** Attach the screenshots and recording (default true). Mind your provider's size limit. */
  attachFiles?: boolean;
  logger?: Logger;
}

/**
 * Emails each report to the team. Like every notifier it never receives the visitor's reply
 * address, so it cannot set Reply-To: replying happens from the stored report, on purpose.
 *
 * ```ts
 * const transport = nodemailer.createTransport(process.env.SMTP_URL);
 * new EmailNotifier({ to: "team@example.com", send: (mail) => transport.sendMail({ ...mail, attachments: mail.attachments.map((a) => ({ ...a, content: Buffer.from(a.content) })) }) });
 * ```
 */
export class EmailNotifier implements Notifier {
  readonly name = "email";
  readonly #options: EmailNotifierOptions;

  constructor(options: EmailNotifierOptions) {
    this.#options = options;
  }

  async notify(n: FeedbackNotification): Promise<void> {
    const attach = this.#options.attachFiles ?? true;
    try {
      await this.#options.send({
        to: this.#options.to,
        ...(this.#options.from ? { from: this.#options.from } : {}),
        subject: `${n.title} (#${n.shortRef})`,
        text: renderText(attach || n.files.length === 0 ? n : { ...n, filesNote: `${n.files.length} stored, not attached` }),
        attachments: attach ? n.files.map((f) => ({ filename: f.name, contentType: f.contentType, content: f.bytes })) : [],
      });
    } catch (error) {
      (this.#options.logger ?? console).warn("email notification could not be sent", { reportId: n.reportId, error: String(error) });
    }
  }
}
