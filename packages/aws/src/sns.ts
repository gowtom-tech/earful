/**
 * Report events to an Amazon SNS topic, standard or FIFO, on the official AWS SDK, for fan-out to
 * queues, Lambda functions or HTTPS endpoints. Credentials and region come from the SDK's default
 * chain.
 *
 * @experimental The whole events API may change in any minor release (docs/versioning.md).
 */
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";
import type { EventPublisher, OutboxEvent } from "@earful-dev/core";
import { attributesOf, isFifo } from "./shared.js";

/** Settings of `SnsPublisher`. @experimental */
export interface SnsPublisherOptions {
  /** The topic ARN. A FIFO topic (ending in .fifo) gets the deduplication and group ids below. */
  topicArn: string;
  /** Deliveries are recorded under this name; keep it stable. Default "sns". */
  name?: string;
  /** Carry the reply email. Default false (docs/events.md#privacy). */
  includeContactEmail?: boolean;
  /** Default: from the SDK's chain. */
  region?: string;
  /** For LocalStack or a VPC endpoint. */
  endpoint?: string;
  /** Bring your own client instead. */
  client?: SNSClient;
}

/**
 * Publishes each event to a topic: the CloudEvent as the message, and `type`, `reportId` and
 * `category` (when the event has one) as message attributes that subscription filter policies can
 * match. On a FIFO topic, `MessageDeduplicationId` is the event id and `MessageGroupId` the report
 * id. Subscribe queues with raw message delivery to receive the CloudEvent unwrapped.
 *
 * @experimental
 */
export class SnsPublisher implements EventPublisher {
  readonly name: string;
  readonly includeContactEmail: boolean;
  private readonly topicArn: string;
  private readonly client: SNSClient;

  constructor(options: SnsPublisherOptions) {
    if (!options.topicArn) throw new TypeError("An SNS publisher needs a topicArn.");
    this.topicArn = options.topicArn;
    this.name = options.name ?? "sns";
    this.includeContactEmail = options.includeContactEmail ?? false;
    this.client =
      options.client ??
      new SNSClient({ ...(options.region ? { region: options.region } : {}), ...(options.endpoint ? { endpoint: options.endpoint } : {}) });
  }

  async publish(event: OutboxEvent, signal: AbortSignal): Promise<void> {
    await this.client.send(
      new PublishCommand({
        TopicArn: this.topicArn,
        Message: event.json,
        MessageAttributes: attributesOf(event),
        ...(isFifo(this.topicArn) ? { MessageDeduplicationId: event.id, MessageGroupId: event.reportId } : {}),
      }),
      { abortSignal: signal },
    );
  }
}
