/**
 * What the SQS and SNS publishers share. @internal
 */
import type { OutboxEvent } from "@earful-dev/core";

/** The report's category, when the event has one (created events do; status changes do not). */
export function categoryOf(event: OutboxEvent): string | undefined {
  try {
    const category = (JSON.parse(event.json) as { data?: { category?: unknown } }).data?.category;
    return typeof category === "string" ? category : undefined;
  } catch {
    return undefined;
  }
}

/** String message attributes for routing and subscription filters: type, reportId, category. */
export function attributesOf(event: OutboxEvent): Record<string, { DataType: "String"; StringValue: string }> {
  const attributes: Record<string, { DataType: "String"; StringValue: string }> = {
    type: { DataType: "String", StringValue: event.type },
    reportId: { DataType: "String", StringValue: event.reportId },
  };
  const category = categoryOf(event);
  if (category !== undefined) attributes.category = { DataType: "String", StringValue: category };
  return attributes;
}

/** FIFO queues and topics end in ".fifo". */
export const isFifo = (nameOrUrl: string) => nameOrUrl.endsWith(".fifo");
