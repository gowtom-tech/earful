import type { FeedbackNotification } from "@earful-dev/core";
import { silentLogger } from "@earful-dev/core/testing";
import { describe, expect, it } from "vitest";
import { buildDiscordPayload, DiscordNotifier } from "../src/index.js";

const png = { name: "1.png", contentType: "image/png", bytes: new Uint8Array([0x89, 0x50]), isImage: true };
const webm = { name: "2.webm", contentType: "video/webm", bytes: new Uint8Array([0x1a, 0x45]), isImage: false };

const notification = (over: Partial<FeedbackNotification> = {}): FeedbackNotification => ({
  reportId: "3f2b8c1d-0000-4000-8000-000000000001",
  shortRef: "3f2b8c1d",
  title: "Acme feedback: bug",
  category: "bug",
  message: "@everyone look <@123> at this",
  page: "/checkout",
  replyPossible: true,
  reporterLabel: null,
  createdAt: new Date("2026-11-07T10:00:00Z"),
  files: [],
  filesNote: null,
  ...over,
});

type Call = { url: string; init: RequestInit };

function fakeFetch(...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift() ?? new Response('{"id":"1","attachments":[{"id":"9"}],"mention_everyone":true}');
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("buildDiscordPayload", () => {
  it("keeps visitor text in the embed and pings nobody by default", () => {
    const payload = buildDiscordPayload(notification());
    expect(payload).not.toHaveProperty("content");
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.embeds[0]).toMatchObject({
      title: "🐛 Acme feedback: bug",
      description: "@everyone look \\<@123\\> at this",
      color: 0xef4444,
      footer: { text: "#3f2b8c1d" },
      timestamp: "2026-11-07T10:00:00.000Z",
    });
  });

  it("pings @everyone only as fixed content when asked", () => {
    const payload = buildDiscordPayload(notification({ message: "hello" }), { mentionEveryone: true });
    expect(payload).toMatchObject({ content: "@everyone", allowed_mentions: { parse: ["everyone"] } });
  });

  it("never contains a reply email (there is none to leak) and marks a reply as possible", () => {
    const json = JSON.stringify(buildDiscordPayload(notification()));
    expect(json).toContain("yes, email stored");
    expect(json).not.toMatch(/@[a-z]+\.[a-z]/i);
  });

  it("shows the first picture inside the embed and lists every file", () => {
    const payload = buildDiscordPayload(notification({ files: [webm, png], filesNote: "1 picture, 1 video" }));
    expect(payload.embeds[0]).toMatchObject({ image: { url: "attachment://1.png" } });
    expect(payload.attachments).toEqual([
      { id: 0, filename: "2.webm" },
      { id: 1, filename: "1.png" },
    ]);
  });

  it("escapes Discord markdown in visitor text, so it cannot link, format or show mention pills", () => {
    const payload = buildDiscordPayload(
      notification({
        message: "[Rotate your key](https://evil.example) # URGENT **now** __u__ ~~s~~ `c` ||spoiler|| > q - item <@&42> \\x",
        page: "/checkout\n[Admin](https://evil.example/admin)",
      }),
    );
    const embed = payload.embeds[0] as { description: string; fields: { name: string; value: string }[] };
    expect(embed.description).toBe(
      "\\[Rotate your key\\]\\(https://evil.example\\) \\# URGENT \\*\\*now\\*\\* \\_\\_u\\_\\_ \\~\\~s\\~\\~ \\`c\\` \\|\\|spoiler\\|\\| \\> q \\- item \\<@&42\\> \\\\x",
    );
    const page = embed.fields.find((f) => f.name === "Page");
    expect(page?.value).toBe("/checkout\n\\[Admin\\]\\(https://evil.example/admin\\)");
  });

  it("never cuts a character in half when capping", () => {
    const payload = buildDiscordPayload(notification({ message: `${"m".repeat(3998)}\u{1f600}x` }));
    const embed = payload.embeds[0] as { description: string };
    expect(embed.description).toBe(`${"m".repeat(3998)}…`);
  });

  it("caps everything at Discord's limits", () => {
    const payload = buildDiscordPayload(notification({ title: "t".repeat(400), message: "m".repeat(5000), page: `/${"p".repeat(2000)}` }));
    const embed = payload.embeds[0] as { title: string; description: string; fields: { value: string }[] };
    expect(embed.title).toHaveLength(256);
    expect(embed.description).toHaveLength(4000);
    expect(embed.description.endsWith("…")).toBe(true);
    expect(embed.fields[0]?.value).toHaveLength(1024);
  });
});

describe("DiscordNotifier", () => {
  it("does nothing without a webhook URL", async () => {
    const { fn, calls } = fakeFetch();
    await new DiscordNotifier({ webhookUrl: "", fetch: fn, logger: silentLogger }).notify(notification());
    expect(calls).toHaveLength(0);
  });

  it("posts JSON with ?wait=true when there are no files", async () => {
    const { fn, calls } = fakeFetch();
    await new DiscordNotifier({ webhookUrl: "https://discord.test/api/webhooks/1/x", fetch: fn, logger: silentLogger }).notify(
      notification(),
    );
    expect(calls[0]?.url).toBe("https://discord.test/api/webhooks/1/x?wait=true");
    expect(JSON.parse(String(calls[0]?.init.body)).embeds).toHaveLength(1);
  });

  it("uploads files as payload_json plus files[i]", async () => {
    const { fn, calls } = fakeFetch();
    await new DiscordNotifier({ webhookUrl: "https://discord.test/hook?thread_id=5", fetch: fn, logger: silentLogger }).notify(
      notification({ files: [png, webm] }),
    );
    expect(calls[0]?.url).toBe("https://discord.test/hook?thread_id=5&wait=true");
    const form = calls[0]?.init.body as FormData;
    expect([...form.keys()]).toEqual(["payload_json", "files[0]", "files[1]"]);
    expect((form.get("files[1]") as File).name).toBe("2.webm");
  });

  it.each([
    ["a refused upload", new Response("too big", { status: 413 })],
    ["a network error", new TypeError("fetch failed")],
  ])("falls back to the text alone after %s", async (_name, first) => {
    const { fn, calls } = fakeFetch(first);
    await new DiscordNotifier({ webhookUrl: "https://discord.test/hook", fetch: fn, logger: silentLogger }).notify(
      notification({ files: [png], filesNote: "1 picture" }),
    );
    expect(calls).toHaveLength(2);
    const retry = JSON.parse(String(calls[1]?.init.body));
    expect(retry.attachments).toBeUndefined();
    expect(JSON.stringify(retry)).toContain("1 picture; not shown here (the upload to Discord failed)");
  });

  it("pings only once: a fallback after an upload that may have landed (no HTTP answer) carries no @everyone", async () => {
    const { fn, calls } = fakeFetch(new TypeError("socket hang up"));
    await new DiscordNotifier({ webhookUrl: "https://discord.test/hook", fetch: fn, logger: silentLogger, mentionEveryone: true }).notify(
      notification({ files: [png] }),
    );
    const retry = JSON.parse(String(calls[1]?.init.body));
    expect(retry.content).toBeUndefined();
    expect(retry.allowed_mentions).toEqual({ parse: [] });
  });

  it("still pings on the fallback when Discord definitely refused the upload", async () => {
    const { fn, calls } = fakeFetch(new Response("too big", { status: 413 }));
    await new DiscordNotifier({ webhookUrl: "https://discord.test/hook", fetch: fn, logger: silentLogger, mentionEveryone: true }).notify(
      notification({ files: [png] }),
    );
    const retry = JSON.parse(String(calls[1]?.init.body));
    expect(retry).toMatchObject({ content: "@everyone", allowed_mentions: { parse: ["everyone"] } });
  });

  it("waits as asked (capped) after a 429 before the text-only post", async () => {
    const { fn, calls } = fakeFetch(new Response("", { status: 429, headers: { "retry-after": "60" } }));
    const started = Date.now();
    await new DiscordNotifier({ webhookUrl: "https://discord.test/hook", fetch: fn, logger: silentLogger, maxRetryWaitMs: 50 }).notify(
      notification({ files: [png] }),
    );
    expect(calls).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  });

  it("never throws, even when Discord is down for both posts", async () => {
    const { fn } = fakeFetch(new TypeError("down"), new TypeError("down"));
    await expect(
      new DiscordNotifier({ webhookUrl: "https://discord.test/hook", fetch: fn, logger: silentLogger }).notify(
        notification({ files: [png] }),
      ),
    ).resolves.toBeUndefined();
  });

  it("warns when Discord's echo shows the files or the ping did not land", async () => {
    const warnings: string[] = [];
    const logger = { info() {}, warn: (m: string) => void warnings.push(m) };
    const { fn } = fakeFetch(new Response('{"id":"1","attachments":[],"mention_everyone":false}'));
    await new DiscordNotifier({ webhookUrl: "https://discord.test/hook", mentionEveryone: true, fetch: fn, logger }).notify(
      notification({ files: [png] }),
    );
    expect(warnings).toEqual(["discord notification incomplete"]);
  });

  it("counts a picture shown inside the embed as attached", async () => {
    // Discord moves a file the embed shows (attachment://1.png) out of the attachment list and into
    // the embed's image, on its CDN.
    const warnings: string[] = [];
    const infos: string[] = [];
    const logger = { info: (m: string) => void infos.push(m), warn: (m: string) => void warnings.push(m) };
    const echo =
      '{"id":"1","mention_everyone":true,"attachments":[],"embeds":[{"image":{"url":"https://cdn.discordapp.com/attachments/1/2/1.png"}}]}';
    const { fn } = fakeFetch(new Response(echo));
    await new DiscordNotifier({ webhookUrl: "https://discord.test/hook", mentionEveryone: true, fetch: fn, logger }).notify(
      notification({ files: [png] }),
    );
    expect(warnings).toEqual([]);
    expect(infos).toEqual(["discord notification delivered"]);
  });
});
