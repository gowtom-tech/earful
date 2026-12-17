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
import { type FeedbackReport, reportCreatedEvent, reportStatusChangedEvent, serializeEvent } from "@earful-dev/core";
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
  "report.created.traced.json": serializeEvent(reportCreatedEvent(report, { source: input.source, traceContext: input.traceContext })),
  "report.status_changed.traced.json": serializeEvent(
    reportStatusChangedEvent(change, { source: input.source, traceContext: input.traceContext }),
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
    for (const name of ["report.created.json", "report.created.contact-email.json", "report.created.traced.json"]) {
      const ok = createdSchema(JSON.parse(readFileSync(join(golden, name), "utf8")));
      expect(createdSchema.errors ?? [], name).toEqual([]);
      expect(ok).toBe(true);
    }
    for (const name of ["report.status_changed.json", "report.status_changed.details.json", "report.status_changed.traced.json"]) {
      const ok = statusSchema(JSON.parse(readFileSync(join(golden, name), "utf8")));
      expect(statusSchema.errors ?? [], name).toEqual([]);
      expect(ok).toBe(true);
    }
  });

  // CloudEvents' distributed tracing extension. A malformed value is dropped, never sent: a consumer
  // must be able to trust what it reads. tracestate means nothing without traceparent.
  it("carries only a well-formed traceparent, and tracestate only with one", () => {
    const traced = (traceContext: { traceparent: string; tracestate?: string }) =>
      JSON.parse(serializeEvent(reportCreatedEvent(report, { source: input.source, traceContext })));
    const good = input.traceContext.traceparent as string;
    for (const bad of [
      "",
      "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", // only version 00 is defined
      "00-00000000000000000000000000000000-00f067aa0ba902b7-01", // all-zero trace id is invalid
      "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01", // all-zero parent id is invalid
      "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01", // lowercase only
      "00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01",
      `${good}-extra`,
      ` ${good}`,
      `${good}\n`,
    ]) {
      const e = traced({ traceparent: bad, tracestate: "congo=t61rcWkgMzE" });
      expect(e, JSON.stringify(bad)).not.toHaveProperty("traceparent");
      expect(e, JSON.stringify(bad)).not.toHaveProperty("tracestate");
    }
    for (const badState of ["x".repeat(513), "a=b\nc=d", "a=\u00e9"]) {
      const e = traced({ traceparent: good, tracestate: badState });
      expect(e.traceparent).toBe(good);
      expect(e).not.toHaveProperty("tracestate");
    }
    const noState = traced({ traceparent: good });
    expect(noState.traceparent).toBe(good);
    expect(noState).not.toHaveProperty("tracestate");
    expect(traced({ traceparent: good, tracestate: "" })).not.toHaveProperty("tracestate");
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
