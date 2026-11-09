import type { FeedbackStatus } from "./types.js";

/**
 * Every triage status, in workflow order: `new` (not looked at), `in_progress` (a person or an
 * agent is working on it), `addressed` (acted on), `declined` (judged not worth doing; owners may
 * reopen it) and `dismissed` (nothing to do: spam, a duplicate). Events carry statuses as an open
 * set, so consumers should still accept values they do not know.
 */
export const FEEDBACK_STATUSES: readonly FeedbackStatus[] = ["new", "in_progress", "addressed", "declined", "dismissed"];

/** Whether a report in `status` is still open (`new` or `in_progress`). Open reports have no `resolvedAt`. */
export function isOpenStatus(status: string): boolean {
  return status === "new" || status === "in_progress";
}
