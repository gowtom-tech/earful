import { context as otelContext } from "@opentelemetry/api";
import { createAttachmentPipeline, withheldNote } from "./attachments.js";
import { type Dispatcher, NotificationQueue } from "./dispatch.js";
import { DEFAULT_LIMITS, DEFAULT_MESSAGES, formatMessage, type Limits, type Messages } from "./rules.js";
import { categoryDimension, countNotification, countReport, inSpan, markFailed } from "./telemetry.js";
import { trimSpace } from "./text.js";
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
import { type RawSubmission, type ValidationErrors, type ValidSubmission, validateSubmission } from "./validate.js";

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

  return {
    async submit(raw, context = {}) {
      // 1. The honeypot: a field people never see or fill. Filled, it is a bot: it gets the usual answer
      // (so it learns nothing), and nothing is stored, notified or published.
      const websiteRaw = raw.website;
      const isSpam = typeof websiteRaw === "string" && trimSpace(websiteRaw).length > 0;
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
        await recordOutcome(raw.category, "refused");
        return checked;
      }

      // 3. The human check, when the host configured one: after validation, so only an otherwise
      // acceptable report costs a call to the verifier. A throw counts as a refusal.
      if (challenge) {
        const token = typeof raw.challengeToken === "string" ? trimSpace(raw.challengeToken) : "";
        const remoteIpVal = context.remoteIp ?? undefined;
        if (token === "" || !(await verifyChallenge(challenge, token, remoteIpVal))) {
          await recordOutcome(raw.category, "refused");
          return { ok: false, errors: { challenge: [challengeFailed] } };
        }
      }

      const id = newId();
      const category = checked.value.category;
      const page = checked.value.page;
      const shortRef = id.replaceAll("-", "").slice(0, 8);

      // One span per report; the steps below are its children.
      return inSpan("earful.report.submit", async (span) => {
        const { kept, withheld, stored, filesLost } = await processAttachments(checked.value, id, attachments, options, logger);
        const report = buildReport(id, checked.value, stored, context, now);
        await saveReport(report, kept, options, logger);
        setSpanAttributes(span, id, shortRef, category, page, kept.length);
        if (notifiers.length > 0) {
          const notification = buildNotification(id, shortRef, report, kept, filesLost, withheld, options, context);
          await dispatchNotification(notification, notifiers, dispatcher, logger, timeoutMs);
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

async function recordOutcome(rawCategory: unknown, outcome: "refused" | "accepted" | "spam"): Promise<void> {
  const category = categoryDimension(rawCategory);
  countReport(category, outcome);
  await inSpan("earful.report.submit", async (span) => {
    span.setAttribute("earful.report.outcome", outcome);
    span.setAttribute("earful.report.category", category);
  });
}

async function verifyChallenge(challenge: ChallengeVerifier, token: string, remoteIp: string | null | undefined): Promise<boolean> {
  const remoteIpVal = remoteIp ?? undefined;
  return await challenge.verify(token, remoteIpVal !== undefined ? { remoteIp: remoteIpVal } : {}).catch(() => false);
}

interface ValidReportData {
  kept: AcceptedFile[];
  withheld: { scan: number; sanitize: number };
  stored: StoredFile[];
  filesLost: boolean;
}

async function processAttachments(
  checked: ValidSubmission,
  id: string,
  attachments: {
    process(
      files: readonly AcceptedFile[],
      reportId: string,
    ): Promise<{ kept: AcceptedFile[]; withheld: { scan: number; sanitize: number } }>;
  },
  options: FeedbackServiceOptions,
  logger: Logger,
): Promise<ValidReportData> {
  const { kept, withheld } = await inSpan("earful.attachments.process", async (attachSpan) => {
    const result = await attachments.process(checked.files, id);
    attachSpan.setAttribute("earful.attachments.kept", result.kept.length);
    return result;
  });

  let stored: StoredFile[] = [];
  let filesLost = false;
  if (kept.length > 0) {
    try {
      if (!options.files) throw new Error("No file store is configured.");
      stored = await inSpan("earful.files.save", () => options.files!.save(id, kept));
    } catch (error) {
      filesLost = true;
      logger.warn("feedback files could not be stored; keeping the report without them", { reportId: id, error: String(error) });
      // A store that failed partway may have kept some: none may outlive the report's record of them.
      await removeFiles(options, logger, id, kept);
    }
  }
  return { kept, withheld, stored, filesLost };
}

function buildReport(
  id: string,
  checked: ValidSubmission,
  stored: StoredFile[],
  context: SubmissionContext,
  now: () => Date,
): FeedbackReport {
  return {
    id,
    category: checked.category,
    message: checked.message,
    contactEmail: checked.contactEmail,
    page: checked.page,
    reporterId: context.reporterId ?? null,
    userAgent: context.userAgent ? context.userAgent.slice(0, 300) : null,
    files: stored,
    status: "new",
    createdAt: now(),
    resolvedAt: null,
    resolution: null,
  };
}

/** Stored first: if this throws, nobody is told about a report that was not kept, and its files go. */
async function saveReport(
  report: FeedbackReport,
  kept: readonly AcceptedFile[],
  options: FeedbackServiceOptions,
  logger: Logger,
): Promise<void> {
  try {
    await inSpan("earful.store.save", () => options.store.save(report));
  } catch (error) {
    if (report.files.length > 0) await removeFiles(options, logger, report.id, kept);
    throw error;
  }
}

/**
 * Deletes whatever a report's files may have left in the store. The keys are fixed by the contract
 * (`{reportId}/{n}.{extension}`), so they are known even when `save` failed partway. Best effort:
 * a failure here is logged and never replaces the error that caused it.
 *
 * If a report store throws after it actually committed the report (a lost reply, a timeout after
 * the write), the files are deleted while the saved report still lists them: the service cannot
 * tell that apart from a failed save (docs/privacy.md).
 */
async function removeFiles(
  options: FeedbackServiceOptions,
  logger: Logger,
  reportId: string,
  files: readonly AcceptedFile[],
): Promise<void> {
  if (!options.files?.delete || files.length === 0) return;
  try {
    await options.files.delete(files.map((f, i) => `${reportId}/${i + 1}.${f.extension}`));
  } catch (error) {
    logger.warn("feedback files could not be cleaned up", { reportId, error: String(error) });
  }
}

function setSpanAttributes(
  span: { setAttribute(key: string, value: string | number | boolean): void },
  id: string,
  shortRef: string,
  category: string,
  page: string | null | undefined,
  keptLength: number,
): void {
  span.setAttribute("earful.report.id", id);
  span.setAttribute("earful.report.short_ref", shortRef);
  span.setAttribute("earful.report.category", category);
  if (page != null) span.setAttribute("url.path", page);
  span.setAttribute("earful.report.files", keptLength);
}

function buildNotification(
  id: string,
  shortRef: string,
  report: FeedbackReport,
  kept: readonly AcceptedFile[],
  filesLost: boolean,
  withheld: { scan: number; sanitize: number },
  options: FeedbackServiceOptions,
  context: SubmissionContext,
): FeedbackNotification {
  return {
    reportId: id,
    shortRef,
    title: `${options.appName ? `${options.appName} feedback` : "Feedback"}: ${report.category}`,
    category: report.category,
    message: report.message,
    page: report.page,
    replyPossible: report.contactEmail !== null,
    reporterLabel: context.reporterLabel ?? null,
    createdAt: report.createdAt,
    files: kept.map((f, i) => ({
      name: `${i + 1}.${f.extension}`,
      contentType: f.contentType,
      bytes: f.bytes,
      isImage: f.contentType.startsWith("image/"),
    })),
    filesNote:
      [
        filesLost ? `${kept.length} could not be stored; shown here only` : kept.length > 0 ? describeFiles(kept) : null,
        withheldNote(withheld),
      ]
        .filter(Boolean)
        .join("; ") || null,
  };
}

async function dispatchNotification(
  notification: FeedbackNotification,
  notifiers: readonly Notifier[],
  dispatcher: Dispatcher,
  logger: Logger,
  timeoutMs: number,
): Promise<void> {
  try {
    const parent = otelContext.active();
    await dispatcher.dispatch(notification, (n) => otelContext.with(parent, () => deliverViaNotifiers(notifiers, n, logger, timeoutMs)));
  } catch (error) {
    logger.warn("feedback notification could not be dispatched", { reportId: notification.reportId, error: String(error) });
  }
}

async function deliverViaNotifiers(
  notifiers: readonly Notifier[],
  notification: FeedbackNotification,
  logger: Logger,
  timeoutMs: number,
): Promise<void> {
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
}
