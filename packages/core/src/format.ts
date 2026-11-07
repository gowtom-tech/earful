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

/**
 * A short ref or id prefix, with or without dashes, as a prefix of the dashed lowercase id
 * ("3f2b8c1d4e" becomes "3f2b8c1d-4e"); null when it is not hex or too long. Stores use it to find
 * a report by the ref people quote.
 */
export function toIdPrefix(value: string | null | undefined): string | null {
  const hex = value?.trim().replaceAll("-", "").toLowerCase() ?? "";
  if (!hex || hex.length > 32 || !/^[0-9a-f]+$/.test(hex)) return null;
  let dashed = "";
  for (let i = 0; i < hex.length; i++) dashed += (i === 8 || i === 12 || i === 16 || i === 20 ? "-" : "") + hex[i];
  return dashed;
}
