import type { FeedbackNotification } from "@earful/core";
import { describe, expect, it } from "vitest";
import { buildSlackPayload, SlackNotifier } from "../src/index.js";

const n: FeedbackNotification = {
  reportId: "id",
  shortRef: "3f2b8c1d",
  title: "Acme feedback: bug",
  category: "bug",
  message: "<!channel> & <https://evil.example|click>",
  page: "/x",
  replyPossible: false,
  reporterLabel: null,
  createdAt: new Date(0),
  files: [{ name: "1.png", contentType: "image/png", bytes: new Uint8Array(1), isImage: true }],
  filesNote: "1 picture",
};

describe("SlackNotifier", () => {
  it("escapes visitor text so it cannot mention or link", () => {
    const json = JSON.stringify(buildSlackPayload(n));
    expect(json).not.toContain("<!channel>");
    expect(json).toContain("&lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;");
  });

  it("marks every mrkdwn text verbatim, so Slack does not parse @channel or auto-link", () => {
    const payload = buildSlackPayload({ ...n, message: "@channel @here @everyone https://evil.example" });
    const mrkdwn = JSON.stringify(payload).match(/"type":"mrkdwn"[^}]*}/g) ?? [];
    expect(mrkdwn.length).toBeGreaterThan(1);
    for (const object of mrkdwn) expect(object).toContain('"verbatim":true');
  });

  it("never cuts a character in half when capping", () => {
    const payload = buildSlackPayload({ ...n, message: `${"m".repeat(2998)}\u{1f600}x` });
    expect(JSON.stringify(payload)).toContain(`"text":"${"m".repeat(2998)}…"`);
  });

  it("says files are not shown", () => {
    expect(JSON.stringify(buildSlackPayload(n))).toContain("1 not shown here (Slack webhooks cannot carry files)");
  });

  it("posts to the webhook and swallows failures", async () => {
    const calls: string[] = [];
    const fetch = (async (url: string) => {
      calls.push(url);
      throw new TypeError("down");
    }) as unknown as typeof globalThis.fetch;
    await expect(
      new SlackNotifier({ webhookUrl: "https://hooks.slack.test/x", fetch, logger: { info() {}, warn() {} } }).notify(n),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["https://hooks.slack.test/x"]);
  });
});
