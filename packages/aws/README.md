# @earful-dev/aws

**Experimental.** Sends Earful report events to Amazon SQS or SNS on the official AWS SDK v3, so a
report becomes a task on a queue, or fans out to queues, Lambda functions and HTTPS subscribers.
See [docs/events.md](https://github.com/gowtom-tech/earful/blob/main/docs/events.md).

```sh
npm install @earful-dev/core @earful-dev/aws @aws-sdk/client-sqs   # or @aws-sdk/client-sns
```

```ts
import { SqsPublisher } from "@earful-dev/aws/sqs";
import { SnsPublisher } from "@earful-dev/aws/sns";

const tasks = new SqsPublisher({ queueUrl: process.env.TASKS_QUEUE_URL! }); // standard or .fifo
const fanout = new SnsPublisher({ topicArn: process.env.REPORTS_TOPIC_ARN!, name: "sns" });
```

- The body is the CloudEvent (`event.json`, untouched); `type`, `reportId` and `category` (when
  the event has one) are string message attributes, for consumers and SNS filter policies.
- On a FIFO queue or topic, `MessageDeduplicationId` is the event id, so AWS drops a redelivery
  within its five-minute window, and `MessageGroupId` is the report id, so one report's events
  stay in order. On a standard queue, deduplicate by the event id yourself.
- Credentials and region come from the SDK's default chain (environment, profile, container or
  instance role); pass `region`, `endpoint` (LocalStack, VPC endpoints) or your own `client`.
- Subscribe SQS queues to an SNS topic with raw message delivery to receive the CloudEvent as is.

Each SDK client is an optional peer dependency: install the one you use. Tested against LocalStack
4.9 (`scripts/start-brokers.sh`).

See [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/aws/CHANGELOG.md).
