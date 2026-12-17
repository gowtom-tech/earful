/**
 * Report events to Amazon SQS, standard or FIFO, on the official AWS SDK. Credentials and region
 * come from the SDK's default chain (environment, profile, container or instance role).
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { EventPublisher, OutboxEvent } from "@earful-dev/core";
import { attributesOf, isFifo } from "./shared.js";

/** Settings of `SqsPublisher`. @experimental */
export interface SqsPublisherOptions {
  /** The queue URL. A FIFO queue (ending in .fifo) gets the deduplication and group ids below. */
  queueUrl: string;
  /** Deliveries are recorded under this name; keep it stable. Default "sqs". */
  name?: string;
  /** Carry the reply email. Default false (docs/events.md#privacy). */
  includeContactEmail?: boolean;
  /** Default: from the SDK's chain (AWS_REGION, the profile...). */
  region?: string;
  /** For LocalStack or a VPC endpoint. */
  endpoint?: string;
  /** Bring your own client instead (its own credentials, retries, region). */
  client?: SQSClient;
}

/**
 * Sends each event as one SQS message: the CloudEvent as the body, and `type`, `reportId` and
 * `category` (when the event has one) as message attributes. On a FIFO queue,
 * `MessageDeduplicationId` is the event id, so SQS itself drops a redelivery within its five-minute
 * window, and `MessageGroupId` is the report id, so one report's events stay in order. Throws when
 * SQS does not take the message, so the relay retries.
 *
 * @experimental
 */
export class SqsPublisher implements EventPublisher {
  readonly name: string;
  readonly includeContactEmail: boolean;
  private readonly queueUrl: string;
  private readonly client: SQSClient;

  constructor(options: SqsPublisherOptions) {
    if (!options.queueUrl) throw new TypeError("An SQS publisher needs a queueUrl.");
    this.queueUrl = options.queueUrl;
    this.name = options.name ?? "sqs";
    this.includeContactEmail = options.includeContactEmail ?? false;
    this.client =
      options.client ??
      new SQSClient({ ...(options.region ? { region: options.region } : {}), ...(options.endpoint ? { endpoint: options.endpoint } : {}) });
  }

  async publish(event: OutboxEvent, signal: AbortSignal): Promise<void> {
    const fifo = isFifo(this.queueUrl);
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: sqsSafe(event.json),
        MessageAttributes: attributesOf(event),
        ...(fifo ? { MessageDeduplicationId: event.id, MessageGroupId: event.reportId } : {}),
      }),
      { abortSignal: signal },
    );
  }
}

/**
 * SQS refuses a message holding any character outside #x9, #xA, #xD, #x20-#xD7FF, #xE000-#xFFFD
 * and #x10000-#x10FFFF (U+FFFE and U+FFFF, which visitor text can carry, included), and would
 * refuse it on every retry. Those become U+FFFD in the body SQS gets; the stored event is unchanged.
 */
function sqsSafe(text: string): string {
  return text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "\uFFFD");
}
