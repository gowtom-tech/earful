/**
 * Shared behaviour tests for storage adapters. A new adapter calls these from its own test file,
 * so every store behaves the same way (docs/adapters.md).
 */
import type { AcceptedFile, FeedbackReport, FileStore, TriageStore } from "@earful-dev/core";
import { sampleFile } from "@earful-dev/core/testing";
import { describe, expect, it } from "vitest";

let counter = 0;
const uuid = () => crypto.randomUUID();

export function report(over: Partial<FeedbackReport> = {}): FeedbackReport {
  counter += 1;
  return {
    id: uuid(),
    category: "bug",
    message: `report ${counter}`,
    contactEmail: "person@example.com",
    page: "/checkout",
    reporterId: null,
    userAgent: null,
    files: [],
    status: "new",
    createdAt: new Date(Date.UTC(2026, 10, 7, 10, 0, counter)),
    resolvedAt: null,
    resolution: null,
    ...over,
  };
}

export function triageStoreConformance(name: string, make: () => Promise<TriageStore>) {
  describe(`${name}: TriageStore conformance`, () => {
    it("saves a report and finds it by id and by short ref", async () => {
      const store = await make();
      const r = report({ files: [{ key: "x/1.png", contentType: "image/png", size: 10 }], reporterId: "u1", userAgent: "UA" });
      await store.save(r);
      expect(await store.find(r.id)).toEqual(r);
      expect(await store.find(r.id.slice(0, 8))).toEqual(r);
      expect(await store.find(r.id.replaceAll("-", "").slice(0, 12).toUpperCase())).toEqual(r);
    });

    it("refuses a second report with the same id", async () => {
      const store = await make();
      const r = report();
      await store.save(r);
      await expect(store.save({ ...r, message: "again" })).rejects.toThrow();
    });

    it("returns null for unknown, ambiguous or malformed refs", async () => {
      const store = await make();
      const a = report({ id: "abcdef01-0000-4000-8000-000000000001" });
      const b = report({ id: "abcdef01-0000-4000-8000-000000000002" });
      await store.save(a);
      await store.save(b);
      expect(await store.find("abcdef01")).toBeNull();
      expect(await store.find("abcdef01-0000-4000-8000-000000000002")).toEqual(b);
      expect(await store.find("ffffffff")).toBeNull();
      expect(await store.find("not-hex")).toBeNull();
      expect(await store.find("")).toBeNull();
    });

    it("lists newest first, filtered by status, limited", async () => {
      const store = await make();
      const older = report({ createdAt: new Date("2026-01-01T00:00:00Z") });
      const newer = report({ createdAt: new Date("2026-02-01T00:00:00Z") });
      const done = report({ createdAt: new Date("2026-03-01T00:00:00Z"), status: "addressed" });
      for (const r of [older, newer, done]) await store.save(r);
      const ids = (rs: FeedbackReport[]) => rs.map((r) => r.id);
      expect(ids(await store.list({ status: "new" })).filter((id) => [older.id, newer.id].includes(id))).toEqual([newer.id, older.id]);
      expect(ids(await store.list({ status: "addressed" }))).toContain(done.id);
      expect(await store.list({ limit: 1 })).toHaveLength(1);
    });

    it("sets and clears triage state", async () => {
      const store = await make();
      const r = report();
      await store.save(r);
      expect(await store.setStatus(r.id, "addressed", "shipped in 1.2.0")).toBe(true);
      const triaged = await store.find(r.id);
      expect(triaged).toMatchObject({ status: "addressed", resolution: "shipped in 1.2.0" });
      expect(triaged?.resolvedAt).toBeInstanceOf(Date);
      expect(await store.setStatus(r.id, "new")).toBe(true);
      expect(await store.find(r.id)).toMatchObject({ status: "new", resolvedAt: null, resolution: null });
      expect(await store.setStatus(uuid(), "dismissed")).toBe(false);
    });

    it("keeps in_progress open and treats declined as resolved, for agents recording decisions", async () => {
      const ids = (rs: FeedbackReport[]) => rs.map((x) => x.id);
      const store = await make();
      const r = report();
      await store.save(r);
      expect(await store.setStatus(r.id, "in_progress", "draft PR opened")).toBe(true);
      expect(await store.find(r.id)).toMatchObject({ status: "in_progress", resolution: "draft PR opened", resolvedAt: null });
      expect(ids(await store.list({ status: "in_progress" }))).toContain(r.id);
      expect(await store.setStatus(r.id, "declined", "not worth doing")).toBe(true);
      const declined = await store.find(r.id);
      expect(declined).toMatchObject({ status: "declined", resolution: "not worth doing" });
      expect(declined?.resolvedAt).toBeInstanceOf(Date);
      expect(ids(await store.list({ status: "declined" }))).toContain(r.id);
      expect(ids(await store.list({ status: "in_progress" }))).not.toContain(r.id);
    });

    it("anonymises a reporter's reports but keeps them and their triage state", async () => {
      const store = await make();
      const reporterId = `user-${uuid()}`;
      const mine = report({ reporterId, userAgent: "UA", files: [{ key: "k/1.png", contentType: "image/png", size: 1 }] });
      const other = report({ reporterId: `user-${uuid()}` });
      await store.save(mine);
      await store.save(other);
      await store.setStatus(mine.id, "addressed", "fixed");
      expect(await store.anonymizeReporter(reporterId)).toEqual({ reports: 1, fileKeys: ["k/1.png"] });
      expect(await store.find(mine.id)).toMatchObject({
        message: mine.message,
        reporterId: null,
        contactEmail: null,
        userAgent: null,
        files: [],
        status: "addressed",
        resolution: "fixed",
      });
      expect((await store.find(other.id))?.contactEmail).toBe("person@example.com");
    });
  });
}

const accepted = (kind: "png" | "webm", index: number, size = 100): AcceptedFile => ({
  index,
  kind,
  contentType: kind === "png" ? "image/png" : "video/webm",
  extension: kind,
  bytes: sampleFile(kind, size),
});

export function fileStoreConformance(name: string, make: () => Promise<FileStore>) {
  describe(`${name}: FileStore conformance`, () => {
    it("stores files under {reportId}/{n}.{ext} and reads them back", async () => {
      const store = await make();
      const id = uuid();
      const files = [accepted("png", 0, 1234), accepted("webm", 1, 4321)];
      const stored = await store.save(id, files);
      expect(stored).toEqual([
        { key: `${id}/1.png`, contentType: "image/png", size: 1234 },
        { key: `${id}/2.webm`, contentType: "video/webm", size: 4321 },
      ]);
      if (store.read) {
        expect(await store.read(`${id}/1.png`)).toEqual(files[0]?.bytes);
        expect(await store.read(`${id}/missing.png`)).toBeNull();
      }
    });

    it("deletes files", async () => {
      const store = await make();
      if (!store.delete || !store.read) return;
      const id = uuid();
      await store.save(id, [accepted("png", 0)]);
      await store.delete([`${id}/1.png`]);
      expect(await store.read(`${id}/1.png`)).toBeNull();
    });

    it("deletes keys that were never stored without an error", async () => {
      // The service cleans up after a failed save by the keys the contract fixes, stored or not.
      const store = await make();
      if (!store.delete) return;
      await expect(store.delete([`${uuid()}/1.png`, `${uuid()}/2.webm`])).resolves.toBeUndefined();
    });
  });
}
