import type { FeedbackNotification, Logger } from "./types.js";

/** Delivers a notification to every notifier. Never rejects. */
export type Deliver = (notification: FeedbackNotification) => Promise<void>;

/**
 * Decides when notifications are delivered. The report is already stored when this is called, so a
 * dispatcher may delay or drop a notification, but must never fail the request.
 */
export interface Dispatcher {
  dispatch(notification: FeedbackNotification, deliver: Deliver): void | Promise<void>;
}

/** Delivers before the response is sent. Simple and predictable; the response waits for the chat. */
export const inlineDispatcher: Dispatcher = {
  dispatch: (notification, deliver) => deliver(notification),
};

/**
 * Hands delivery to the platform's "run after the response" hook, e.g. Next.js `after`, or
 * `ctx.waitUntil` on Cloudflare and Vercel functions, where work left running after the response
 * may otherwise be frozen.
 *
 * ```ts
 * import { after } from "next/server";
 * dispatcher: scheduledDispatcher((task) => after(task))
 * ```
 */
export function scheduledDispatcher(schedule: (task: () => Promise<void>) => void): Dispatcher {
  return { dispatch: (notification, deliver) => schedule(() => deliver(notification)) };
}

export interface NotificationQueueOptions {
  /** Notifications waiting at most; when full, new ones are dropped and logged. Default 200. */
  capacity?: number;
  /**
   * Bytes of files the queue may hold in memory (default 48 MiB). Over it, a notification is queued
   * without its files and says they were stored but are not shown.
   */
  fileBudgetBytes?: number;
  logger?: Logger;
}

const sizeOf = (n: FeedbackNotification) => n.files.reduce((sum, f) => sum + f.bytes.length, 0);

/**
 * The default for long-running servers: delivery happens one at a time, off the request, so a slow
 * or failing chat service never delays or fails a response. Bounded in count and in memory.
 */
export class NotificationQueue implements Dispatcher {
  readonly #capacity: number;
  readonly #fileBudget: number;
  readonly #logger: Logger;
  readonly #items: { notification: FeedbackNotification; deliver: Deliver; size: number }[] = [];
  #queuedBytes = 0;
  #running: Promise<void> | null = null;

  constructor(options: NotificationQueueOptions = {}) {
    this.#capacity = options.capacity ?? 200;
    this.#fileBudget = options.fileBudgetBytes ?? 48 * 1024 * 1024;
    this.#logger = options.logger ?? console;
  }

  /** Notifications waiting (not counting the one being delivered). */
  get size(): number {
    return this.#items.length;
  }

  /** Bytes of files currently held. */
  get queuedFileBytes(): number {
    return this.#queuedBytes;
  }

  dispatch(notification: FeedbackNotification, deliver: Deliver): void {
    if (this.#items.length >= this.#capacity) {
      this.#logger.warn("feedback notification queue is full; dropped", { reportId: notification.reportId });
      return;
    }
    let item = notification;
    let size = sizeOf(item);
    if (size > 0 && this.#queuedBytes + size > this.#fileBudget) {
      this.#logger.warn("feedback notification files over the queue's memory budget; sending the text alone", {
        reportId: notification.reportId,
      });
      item = {
        ...notification,
        files: [],
        filesNote: notification.filesNote ?? `${notification.files.length} stored, not shown here`,
      };
      size = 0;
    }
    this.#queuedBytes += size;
    this.#items.push({ notification: item, deliver, size });
    this.#running ??= this.#run();
  }

  /** Resolves when everything queued so far has been delivered (tests, graceful shutdown). */
  async drain(): Promise<void> {
    while (this.#running) await this.#running;
  }

  async #run(): Promise<void> {
    // Yield first, so the response goes out before any delivery starts.
    await Promise.resolve();
    try {
      for (let next = this.#items.shift(); next; next = this.#items.shift()) {
        this.#queuedBytes -= next.size;
        try {
          await next.deliver(next.notification);
        } catch (error) {
          this.#logger.warn("feedback notification could not be delivered", {
            reportId: next.notification.reportId,
            error: String(error),
          });
        }
      }
    } finally {
      this.#running = null;
    }
  }
}
