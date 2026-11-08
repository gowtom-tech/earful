/**
 * The event contract: the TypeScript implementation must produce the golden files byte for byte,
 * and the golden files must match the published JSON Schemas. The .NET tests check the same golden
 * files (dotnet/tests/Earful.Tests/EventContractTests.cs), so both languages emit identical JSON.
 *
 * To change an event on purpose, run with EARFUL_UPDATE_GOLDEN=1, read the diff, and update the
 * .NET implementation until its tests pass too.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FeedbackReport, reportCreatedEvent, reportStatusChangedEvent, serializeEvent } from "@earful/core";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";

const dir = join(import.meta.dirname, "..", "events");
const golden = join(dir, "golden");
const input = JSON.parse(readFileSync(join(golden, "input.json"), "utf8"));
const report: FeedbackReport = {
  ...input.report,
  createdAt: new Date(input.report.createdAt),
  resolvedAt: null,
};
const change = { ...input.statusChange, reportId: report.id, changedAt: new Date(input.statusChange.changedAt) };

const outputs: Record<string, string> = {
  "report.created.json": serializeEvent(reportCreatedEvent(report, { source: input.source })),
  "report.created.contact-email.json": serializeEvent(reportCreatedEvent(report, { source: input.source, includeContactEmail: true })),
  "report.status_changed.json": serializeEvent(reportStatusChangedEvent(change, { source: input.source })),
  "report.status_changed.details.json": serializeEvent(
    reportStatusChangedEvent({ ...change, ...input.statusChangeDetails }, { source: input.source }),
  ),
};

if (process.env.EARFUL_UPDATE_GOLDEN === "1") {
  for (const [name, json] of Object.entries(outputs)) writeFileSync(join(golden, name), json);
}

const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats.default(ajv);
const schema = (name: string) => ajv.compile(JSON.parse(readFileSync(join(dir, name), "utf8")));
const createdSchema = schema("report.created.v1.schema.json");
const statusSchema = schema("report.status_changed.v1.schema.json");

describe("event contract (golden files)", () => {
  for (const [name, json] of Object.entries(outputs)) {
    it(`TypeScript writes ${name} byte for byte`, () => {
      expect(json).toBe(readFileSync(join(golden, name), "utf8"));
    });
  }

  it("the golden files match their JSON Schemas", () => {
    for (const name of ["report.created.json", "report.created.contact-email.json"]) {
      const ok = createdSchema(JSON.parse(readFileSync(join(golden, name), "utf8")));
      expect(createdSchema.errors ?? [], name).toEqual([]);
      expect(ok).toBe(true);
    }
    for (const name of ["report.status_changed.json", "report.status_changed.details.json"]) {
      const ok = statusSchema(JSON.parse(readFileSync(join(golden, name), "utf8")));
      expect(statusSchema.errors ?? [], name).toEqual([]);
      expect(ok).toBe(true);
    }
  });

  it("treats statuses as an open set, so a status added later validates", () => {
    const later = JSON.parse(outputs["report.status_changed.json"]!);
    later.data.status = "declined";
    later.data.previousStatus = "in_progress";
    expect(statusSchema(later)).toBe(true);
  });

  it("leaves actor, reason and links out when not given", () => {
    expect(Object.keys(JSON.parse(outputs["report.status_changed.json"]!).data)).toEqual([
      "reportId",
      "shortRef",
      "previousStatus",
      "status",
      "resolution",
      "changedAt",
    ]);
    expect(JSON.parse(outputs["report.status_changed.details.json"]!).data).toMatchObject(input.statusChangeDetails);
  });

  it("never carries file bytes, and the reply email only on opt-in", () => {
    const plain = JSON.parse(outputs["report.created.json"]!);
    expect(plain.data).not.toHaveProperty("contactEmail");
    expect(plain.data.replyPossible).toBe(true);
    expect(Object.keys(plain.data.files[0])).toEqual(["key", "contentType", "size"]);
    expect(JSON.parse(outputs["report.created.contact-email.json"]!).data.contactEmail).toBe("person@example.com");
  });

  it("the schemas refuse an event with a field they do not know", () => {
    const extra = JSON.parse(outputs["report.created.json"]!);
    extra.data.bytes = "AAAA";
    expect(createdSchema(extra)).toBe(false);
  });
});
