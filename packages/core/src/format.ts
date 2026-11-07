import type { FeedbackNotification } from "./types.js";

/**
 * The facts every notifier shows besides the title and the message, as label/value pairs. Shared so
 * that Discord, Slack and email say the same thing. Never contains the reply email.
 */
export function notificationFields(n: FeedbackNotification): [label: string, value: string][] {
  const fields: [string, string][] = [["Page", n.page ?? "-"]];
  if (n.reporterLabel) fields.push(["Reporter", n.reporterLabel]);
  fields.push(["Reply possible", n.replyPossible ? "yes, email stored" : "no email given"]);
  fields.push(["Ref", n.shortRef]);
  if (n.filesNote) fields.push(["Attachments", n.filesNote]);
  return fields;
}

/** The whole notification as plain text: title, message, then one "Label: value" line per field. */
export function renderText(n: FeedbackNotification): string {
  const lines = notificationFields(n).map(([label, value]) => `${label}: ${value}`);
  return `${n.title}\n\n${n.message}\n\n${lines.join("\n")}`;
}
