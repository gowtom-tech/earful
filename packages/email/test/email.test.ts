import type { FeedbackNotification } from "@feedback-relay/core";
import { describe, expect, it } from "vitest";
import { EmailNotifier, type FeedbackEmail } from "../src/index.js";

const n: FeedbackNotification = {
  reportId: "id",
  shortRef: "3f2b8c1d",
  title: "Acme feedback: idea",
  category: "idea",
  message: "Dark mode",
  page: null,
  replyPossible: true,
  reporterLabel: null,
  createdAt: new Date(0),
  files: [{ name: "1.png", contentType: "image/png", bytes: new Uint8Array([1, 2]), isImage: true }],
  filesNote: "1 picture",
};

describe("EmailNotifier", () => {
  it("sends the text and the files", async () => {
    const sent: FeedbackEmail[] = [];
    await new EmailNotifier({ to: "team@example.com", send: async (m) => void sent.push(m) }).notify(n);
    expect(sent[0]).toMatchObject({ to: "team@example.com", subject: "Acme feedback: idea (#3f2b8c1d)" });
    expect(sent[0]?.text).toContain("Reply possible: yes, email stored");
    expect(sent[0]?.attachments.map((a) => a.filename)).toEqual(["1.png"]);
  });

  it("can leave the files out", async () => {
    const sent: FeedbackEmail[] = [];
    await new EmailNotifier({ to: "t@example.com", attachFiles: false, send: async (m) => void sent.push(m) }).notify(n);
    expect(sent[0]?.attachments).toEqual([]);
    expect(sent[0]?.text).toContain("Attachments: 1 stored, not attached");
  });

  it("never throws", async () => {
    const send = async () => {
      throw new Error("smtp down");
    };
    await expect(new EmailNotifier({ to: "t@example.com", send, logger: { info() {}, warn() {} } }).notify(n)).resolves.toBeUndefined();
  });
});
