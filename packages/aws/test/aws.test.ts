import { describe, expect, it } from "vitest";
import { attributesOf, categoryOf, isFifo } from "../src/shared.js";
import { SnsPublisher } from "../src/sns.js";
import { SqsPublisher } from "../src/sqs.js";

const created = {
  id: "r1:dev.earful.report.created.v1:1",
  type: "dev.earful.report.created.v1",
  reportId: "r1",
  json: '{"data":{"category":"bug"}}',
};
const status = {
  id: "r1:dev.earful.report.status_changed.v1:1",
  type: "dev.earful.report.status_changed.v1",
  reportId: "r1",
  json: '{"data":{}}',
};

describe("AWS publishers", () => {
  it("carry type, reportId and category (when there is one) as string attributes", () => {
    expect(attributesOf(created)).toEqual({
      type: { DataType: "String", StringValue: created.type },
      reportId: { DataType: "String", StringValue: "r1" },
      category: { DataType: "String", StringValue: "bug" },
    });
    expect(Object.keys(attributesOf(status))).toEqual(["type", "reportId"]);
    expect(categoryOf({ ...created, json: "not json" })).toBeUndefined();
  });

  it("recognise FIFO queues and topics", () => {
    expect(isFifo("https://sqs.eu-west-1.amazonaws.com/123/tasks.fifo")).toBe(true);
    expect(isFifo("arn:aws:sns:eu-west-1:123:tasks")).toBe(false);
  });

  it("need a queue or topic, default their names, and never carry the email unless told to", () => {
    expect(() => new SqsPublisher({ queueUrl: "" })).toThrow(/queueUrl/);
    expect(() => new SnsPublisher({ topicArn: "" })).toThrow(/topicArn/);
    const sqs = new SqsPublisher({ queueUrl: "https://q", region: "eu-west-1" });
    const sns = new SnsPublisher({ topicArn: "arn:aws:sns:eu-west-1:1:t", region: "eu-west-1", includeContactEmail: true });
    expect([sqs.name, sqs.includeContactEmail, sns.name, sns.includeContactEmail]).toEqual(["sqs", false, "sns", true]);
  });
});
