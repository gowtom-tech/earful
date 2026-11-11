import { context as otelContext } from "@opentelemetry/api";
import { createAttachmentPipeline, withheldNote } from "./attachments.js";
import { type Dispatcher, NotificationQueue } from "./dispatch.js";
import { DEFAULT_LIMITS, DEFAULT_MESSAGES, formatMessage, type Limits, type Messages } from "./rules.js";
import { categoryDimension, countNotification, countReport, inSpan, markFailed } from "./telemetry.js";
import type { ChallengeVerifier } from "./turnstile.js";
import type {
  AcceptedFile,
  AttachmentOptions,
  FeedbackNotification,
  FeedbackReport,
  FeedbackStore,
  FileStore,
  Logger,
  Notifier,
  StoredFile,
} from "./types.js";
import { type RawSubmission, type ValidationErrors, validateSubmission } from "./validate.js";

export interface FeedbackServiceOptions {
  /** Where reports are kept. Required: the report is the record. */
  store: FeedbackStore;
  /** Where screenshots and recordings are kept. Without one, files only reach the notifiers. */
  files?: FileStore;
  /** Who to ping. Each is independent: one failing never stops the others. */
  notifiers?: readonly Notifier[];
  /** Shown in notification titles: "Acme feedback: bug". */
  appName?: string;
  limits?: Partial<Limits>;
  /**
   * How attachments are sanitized and scanned. Safe by default; see docs/attachment-security.md.
   *
   * @experimental
   */
  attachments?: AttachmentOptions;
  /** Replace any default message, e.g. to translate them. */
  messages?: Partial<Messages>;
  /** When notifications are delivered. Default: an in-process NotificationQueue. */
  dispatcher?: Dispatcher;
  /** Per-notifier time limit in milliseconds. Default 30 000. */
  notifyTimeoutMs?: number;
  /** Verify human challenge tokens (Cloudflare Turnstile, etc.). */
  challenge?: ChallengeVerifier;
  logger?: Logger;
  /** For tests. */
  now?: () => Date;
  /** For tests. */
  newId?: () => string;
}

/** Who sent the report, as the host knows it. Never taken from the request body. */
export interface SubmissionContext {
  /** The host's own user id, stored on the report (for account deletion). */
  reporterId?: string | null;
  /** A display name for notifications, e.g. a username. Not stored. */
  reporterLabel?: string | null;
  /** Stored only when given; the HTTP handler passes it only with `storeUserAgent`. */
  userAgent?: string | null;
  /** The visitor's IP address, forwarded to the challenge verifier. */
  remoteIp?: string | null;
}

export type SubmitResult = { ok: true; id: string } | { ok: false; errors: ValidationErrors };

export interface FeedbackService {
  submit(raw: RawSubmission, context?: SubmissionContext): Promise<SubmitResult>;
  /** Resolves when queued notifications are delivered, if the dispatcher queues (tests, shutdown). */
  drain(): Promise<void>;
}

const describeFiles = (files: readonly AcceptedFile[]): string => {
  const videos = files.filter((f) => f.contentType.startsWith("video/")).length;
  const pictures = files.length - videos;
  const parts: string[] = [];
  if (pictures) parts.push(pictures === 1 ? "1 picture" : `${pictures} pictures`);
  if (videos) parts.push(videos === 1 ? "1 video" : `${videos} videos`);
  return parts.join(", ");
};

/**
 * The pipeline, in the order the contract fixes: validate everything, store the files, store the
 * report, then notify. A failing file store loses only the files' storage (the notification carries
 * them and says so); a failing report store fails the request and notifies nobody.
 */
export function createFeedbackService(options: FeedbackServiceOptions): FeedbackService {
  const logger = options.logger ?? console;
  const dispatcher = options.dispatcher ?? new NotificationQueue({ logger });
  const notifiers = options.notifiers ?? [];
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const timeoutMs = options.notifyTimeoutMs ?? 30_000;

  const attachments = createAttachmentPipeline(options.attachments, { ...DEFAULT_LIMITS, ...options.limits }, logger);
  const challenge = options.challenge;
  const challengeFailed = formatMessage(
    { ...DEFAULT_MESSAGES, ...options.messages }["challenge.failed"] ?? DEFAULT_MESSAGES["challenge.failed"],
    { ...DEFAULT_LIMITS, ...options.limits },
  );

  if (!options.files) {
    logger.info("earful: no file store configured; attached files will only reach the notifiers");
  }

  const deliver = async (notification: FeedbackNotification) => {
    for (const notifier of notifiers) {
      await inSpan("earful.notify", async (notifySpan) => {
        notifySpan.setAttribute("earful.notifier", notifier.name);
        try {
          await notifier.notify(notification, AbortSignal.timeout(timeoutMs));
          countNotification(notifier.name, "sent");
        } catch (error) {
          markFailed(notifySpan, error);
          countNotification(notifier.name, "failed");
          logger.warn(`feedback notifier "${notifier.name}" failed`, { reportId: notification.reportId, error: String(error) });
        }
      });
    }
  };

  /**
   * Deletes whatever a report's files may have left in the store. The keys are fixed by the contract
   * (`{reportId}/{n}.{extension}`), so they are known even when `save` failed partway. Best effort:
   * a failure here is logged and never replaces the error that caused it.
   *
   * If a report store throws after it actually committed the report (a lost reply, a timeout after
   * the write), the files are deleted while the saved report still lists them: the service cannot
   * tell that apart from a failed save (docs/privacy.md).
   */
  const removeFiles = async (reportId: string, files: readonly AcceptedFile[]) => {
    if (!options.files?.delete || files.length === 0) return;
    try {
      await options.files.delete(files.map((f, i) => `${reportId}/${i + 1}.${f.extension}`));
    } catch (error) {
      logger.warn("feedback files could not be cleaned up", { reportId, error: String(error) });
    }
  };

  return {
    async submit(raw, context = {}) {
      // 1. The honeypot: a field people never see or fill. Filled, it is a bot: it gets the usual answer
      // (so it learns nothing), and nothing is stored, notified or published.
      const websiteRaw = raw.website;
      const isSpam = typeof websiteRaw === "string" && websiteRaw.trim().length > 0;
      if (isSpam) {
        const spamId = newId();
        const category = categoryDimension(raw.category);
        countReport(category, "spam");
        await inSpan("earful.report.submit", async (span) => {
          span.setAttribute("earful.report.outcome", "spam");
          span.setAttribute("earful.report.category", category);
        });
        return { ok: true, id: spamId };
      }

      // 2. Validation.
      const checked = validateSubmission(raw, { limits: options.limits, messages: options.messages, files: attachments.policy });
      if (!checked.ok) {
        // The visitor's mistake, not an error: a span and a count, never the free-text category.
        const category = categoryDimension(raw.category);
        countReport(category, "refused");
        await inSpan("earful.report.submit", async (span) => {
          span.setAttribute("earful.report.outcome", "refused");
          span.setAttribute("earful.report.category", category);
        });
        return checked;
      }

      // 3. The human check, when the host configured one: after validation, so only an otherwise
      // acceptable report costs a call to the verifier. A throw counts as a refusal.
      if (challenge) {
        const token = typeof raw.challengeToken === "string" ? raw.challengeToken.trim() : "";
        const remoteIp = context.remoteIp ?? undefined;
        const human = token !== "" && (await challenge.verify(token, remoteIp !== undefined ? { remoteIp } : {}).catch(() => false));
        if (!human) {
          const category = categoryDimension(raw.category);
          countReport(category, "refused");
          await inSpan("earful.report.submit", async (span) => {
            span.setAttribute("earful.report.outcome", "refused");
            span.setAttribute("earful.report.category", category);
          });
          return { ok: false, errors: { challenge: [challengeFailed] } };
        }
      }

      const id = newId();
      const category = checked.value.category;
      const page = checked.value.page;

      const shortRef = id.replaceAll("-", "").slice(0, 8);

      let stored: StoredFile[] = [];
      let filesLost = false;

      // One span per report; the steps below are its children.
      return inSpan("earful.report.submit", async (span) => {
        // Sanitizers and the scanner: a file that fails them is withheld, never stored or forwarded.
        const { kept, withheld } = await inSpan("earful.attachments.process", async (attachSpan) => {
          const result = await attachments.process(checked.value.files, id);
          attachSpan.setAttribute("earful.attachments.kept", result.kept.length);
          return result;
        });
        const valid = { ...checked.value, files: kept };

        if (valid.files.length > 0) {
          try {
            if (!options.files) throw new Error("No file store is configured.");
            const files = options.files;
            stored = await inSpan("earful.files.save", () => files.save(id, valid.files));
          } catch (error) {
            // The report matters more than its pictures: keep it, and say in the ping what was lost.
            filesLost = true;
            logger.warn("feedback files could not be stored; keeping the report without them", { reportId: id, error: String(error) });
            // A store that failed partway may have kept some: none may outlive the report's record of them.
            await removeFiles(id, valid.files);
          }
        }

        const report: FeedbackReport = {
          id,
          category: valid.category,
          message: valid.message,
          contactEmail: valid.contactEmail,
          page: valid.page,
          reporterId: context.reporterId ?? null,
          userAgent: context.userAgent ? context.userAgent.slice(0, 300) : null,
          files: stored,
          status: "new",
          createdAt: now(),
          resolvedAt: null,
          resolution: null,
        };

        // Stored first: if this throws, nobody is told about a report that was not kept, and its files go.
        try {
          await inSpan("earful.store.save", () => options.store.save(report));
        } catch (error) {
          if (stored.length > 0) await removeFiles(id, valid.files);
          throw error;
        }

        // Set root span attributes.
        span.setAttribute("earful.report.id", id);
        span.setAttribute("earful.report.short_ref", shortRef);
        span.setAttribute("earful.report.category", category);
        if (page != null) span.setAttribute("url.path", page);
        span.setAttribute("earful.report.files", kept.length);

        if (notifiers.length > 0) {
          const notification: FeedbackNotification = {
            reportId: id,
            shortRef,
            title: `${options.appName ? `${options.appName} feedback` : "Feedback"}: ${report.category}`,
            category: report.category,
            message: report.message,
            page: report.page,
            replyPossible: report.contactEmail !== null,
            reporterLabel: context.reporterLabel ?? null,
            createdAt: report.createdAt,
            // Our own names (1.png, 2.webm), never the visitor's. Sent even when storing failed: the
            // bytes are in hand, and the notification is then their only copy.
            files: valid.files.map((f, i) => ({
              name: `${i + 1}.${f.extension}`,
              contentType: f.contentType,
              bytes: f.bytes,
              isImage: f.contentType.startsWith("image/"),
            })),
            filesNote:
              [
                filesLost
                  ? `${valid.files.length} could not be stored; shown here only`
                  : valid.files.length > 0
                    ? describeFiles(valid.files)
                    : null,
                withheldNote(withheld),
              ]
                .filter(Boolean)
                .join("; ") || null,
          };
          try {
            // A queue delivers later, on its own: each notifier's span keeps this report's span as its parent.
            const parent = otelContext.active();
            await dispatcher.dispatch(notification, (n) => otelContext.with(parent, () => deliver(n)));
          } catch (error) {
            logger.warn("feedback notification could not be dispatched", { reportId: id, error: String(error) });
          }
        }

        span.setAttribute("earful.report.outcome", "accepted");
        countReport(category, "accepted");

        return { ok: true, id };
      });
    },

    async drain() {
      if (dispatcher instanceof NotificationQueue) await dispatcher.drain();
    },
  };
}
