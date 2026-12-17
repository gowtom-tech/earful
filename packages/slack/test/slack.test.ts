import type { FeedbackNotification } from "@earful-dev/core";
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

  it("keeps filesNote when filesAttached is true", () => {
    const json = JSON.stringify(buildSlackPayload(n, { filesAttached: true }));
    expect(json).toContain("1 picture");
    expect(json).not.toContain("not shown here");
  });

  it("posts message and uploads files via Slack Bot API when botToken and channelId are set", async () => {
    const calls: { url: string; method?: string; headers?: Record<string, string>; body?: unknown }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, headers: init?.headers as Record<string, string>, body: init?.body });
      if (url.endsWith("/chat.postMessage")) {
        return new Response(JSON.stringify({ ok: true, ts: "1700000000.000100" }), { status: 200 });
      }
      if (url.endsWith("/files.getUploadURLExternal")) {
        return new Response(JSON.stringify({ ok: true, upload_url: "https://files.slack.test/upload/F1", file_id: "F1" }), { status: 200 });
      }
      if (url === "https://files.slack.test/upload/F1") {
        return new Response("OK", { status: 200 });
      }
      if (url.endsWith("/files.completeUploadExternal")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof globalThis.fetch;

    const warnings: unknown[] = [];
    const notifier = new SlackNotifier({
      botToken: "xoxb-secret",
      channelId: "C123",
      apiBaseUrl: "https://api.slack.test/api",
      fetch,
      logger: { info() {}, warn: (...args) => warnings.push(args) },
    });

    await notifier.notify(n);

    expect(warnings).toEqual([]);
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.slack.test/api/chat.postMessage",
      "https://api.slack.test/api/files.getUploadURLExternal",
      "https://files.slack.test/upload/F1",
      "https://api.slack.test/api/files.completeUploadExternal",
    ]);

    expect(calls[0]?.headers?.authorization).toBe("Bearer xoxb-secret");
    const postBody = JSON.parse(String(calls[0]?.body));
    expect(postBody.channel).toBe("C123");
    expect(JSON.stringify(postBody)).toContain("1 picture");
    expect(JSON.stringify(postBody)).not.toContain("not shown here");

    expect(String(calls[1]?.body)).toContain("filename=1.png");
    expect(String(calls[1]?.body)).toContain("length=1");
    expect(calls[2]?.body).toBeInstanceOf(Uint8Array);

    const completeBody = JSON.parse(String(calls[3]?.body));
    expect(completeBody).toEqual({
      files: [{ id: "F1", title: "1.png" }],
      channel_id: "C123",
      thread_ts: "1700000000.000100",
    });
  });

  it("posts only chat.postMessage in Bot API mode when there are no files", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ok: true, ts: "1700000000.000200" }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await new SlackNotifier({
      botToken: "xoxb-secret",
      channelId: "C123",
      apiBaseUrl: "https://api.slack.test/api",
      fetch,
      logger: { info() {}, warn() {} },
    }).notify({ ...n, files: [], filesNote: null });

    expect(urls).toEqual(["https://api.slack.test/api/chat.postMessage"]);
  });

  it("warns and skips file uploads when chat.postMessage returns ok:false", async () => {
    const urls: string[] = [];
    const warnings: unknown[] = [];
    const fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await expect(
      new SlackNotifier({
        botToken: "xoxb-secret",
        channelId: "C999",
        apiBaseUrl: "https://api.slack.test/api",
        fetch,
        logger: { info() {}, warn: (...args) => warnings.push(args) },
      }).notify(n),
    ).resolves.toBeUndefined();

    expect(urls).toEqual(["https://api.slack.test/api/chat.postMessage"]);
    expect(warnings.length).toBe(1);
  });

  it("warns and still resolves if a Bot API file upload fails after the message posts", async () => {
    const warnings: unknown[] = [];
    const fetch = (async (url: string) => {
      if (url.endsWith("/chat.postMessage")) {
        return new Response(JSON.stringify({ ok: true, ts: "1700000000.000300" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error: "missing_scope" }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await expect(
      new SlackNotifier({
        botToken: "xoxb-secret",
        channelId: "C123",
        apiBaseUrl: "https://api.slack.test/api",
        fetch,
        logger: { info() {}, warn: (...args) => warnings.push(args) },
      }).notify(n),
    ).resolves.toBeUndefined();

    expect(warnings.length).toBeGreaterThan(0);
  });

  it("does nothing when neither webhookUrl nor botToken+channelId is configured", async () => {
    let called = false;
    const fetch = (async () => {
      called = true;
      return new Response("ok");
    }) as unknown as typeof globalThis.fetch;

    await new SlackNotifier({ fetch }).notify(n);
    expect(called).toBe(false);
  });
});
