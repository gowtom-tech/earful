import { createTriageHandler, type FeedbackReport, withEvents } from "@earful-dev/core";
import { MemoryFeedbackStore, MemoryFileStore } from "@earful-dev/core/testing";
import { describe, expect, it } from "vitest";
import { type CliIo, run } from "../src/cli.js";

// The CLI against a real triage handler over memory stores: fetch is the handler itself.

const BASE = "http://shop.test/api/triage";

function report(over: Partial<FeedbackReport> = {}): FeedbackReport {
  return {
    id: crypto.randomUUID(),
    category: "bug",
    message: "The footer says 2025",
    contactEmail: "private.person@example.com",
    page: "/about",
    reporterId: null,
    userAgent: "Test/1.0",
    files: [],
    status: "new",
    createdAt: new Date("2026-11-09T10:00:00Z"),
    resolvedAt: null,
    resolution: null,
    ...over,
  };
}

async function setup(env: Record<string, string | undefined> = { EARFUL_URL: BASE, EARFUL_TOKEN: "t", USER: "alex" }) {
  const raw = new MemoryFeedbackStore();
  const store = withEvents(raw, { source: "https://shop.test", publishers: [{ name: "agent", publish: async () => {} }] });
  const files = new MemoryFileStore();
  const handler = createTriageHandler({ store, files, tokens: ["t"], basePath: "/api/triage" });
  const out: string[] = [];
  const err: string[] = [];
  const written = new Map<string, Uint8Array>();
  const io: CliIo = {
    env,
    fetch: (input, init) => handler(new Request(input, init)),
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    writeFile: async (path, bytes) => void written.set(path, bytes),
  };
  const cli = (...argv: string[]) => run(argv, io);
  return { raw, files, cli, out, err, written };
}

const shortRef = (r: FeedbackReport) => r.id.replaceAll("-", "").slice(0, 8);

describe("earful", () => {
  it("lists reports, one line each, newest first, filtered by status", async () => {
    const { raw, cli, out } = await setup();
    const older = report({ createdAt: new Date("2026-11-08T09:00:00Z"), status: "declined", message: "Make it pink" });
    const newer = report();
    await raw.save(older);
    await raw.save(newer);

    expect(await cli("list")).toBe(0);
    expect(out).toHaveLength(2);
    expect(out[0]).toContain(shortRef(newer));
    expect(out[0]).toContain("new");
    expect(out[0]).toContain("The footer says 2025");
    expect(out[1]).toContain(shortRef(older));

    out.length = 0;
    expect(await cli("list", "--status", "declined")).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("Make it pink");
    expect(out.join("\n")).not.toContain("private.person");
  });

  it("never prints a terminal escape sequence from a report", async () => {
    const { raw, cli, out } = await setup();
    const evil = "hi\u001b]52;c;Y3VybCBldmlsfHNo\u0007 \u001b[2K\r\u009b31m\u202egnp.exe\nsecond line";
    const r = report({ message: evil, page: "/x\u001b[31mRED", resolution: "\u001b]8;;https://evil.example\u0007ok" });
    await raw.save(r);
    for (const argv of [["list"], ["show", shortRef(r)], ["show", shortRef(r), "--json"], ["list", "--json"]]) {
      out.length = 0;
      expect(await cli(...argv)).toBe(0);
      const printed = out.join("\n");
      // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting that none are printed
      expect(printed, argv.join(" ")).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028-\u202e]/);
    }
    out.length = 0;
    await cli("show", shortRef(r));
    expect(out.join("\n")).toContain("hi\\u001b]52;c;Y3VybCBldmlsfHNo\\u0007 \\u001b[2K\\u000d\\u009b31m\\u202egnp.exe\nsecond line");
    expect(out).toContain("page: /x\\u001b[31mRED");
    out.length = 0;
    await cli("show", shortRef(r), "--json");
    expect(JSON.parse(out.join("\n")).message).toBe(evil);
  });

  it("says in one line, and exits 1, when the server cannot be reached", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      env: { EARFUL_URL: BASE, EARFUL_TOKEN: "t" },
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
        });
      },
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      writeFile: async () => {},
    };
    expect(await run(["list"], io)).toBe(1);
    expect(err).toEqual([`cannot reach ${BASE}: ECONNREFUSED`]);
    expect(out).toEqual([]);
  });

  it("still throws errors that are not about reaching the server", async () => {
    const io: CliIo = {
      env: { EARFUL_URL: BASE, EARFUL_TOKEN: "t" },
      fetch: async () => {
        throw new RangeError("a bug");
      },
      stdout: () => {},
      stderr: () => {},
      writeFile: async () => {},
    };
    await expect(run(["list"], io)).rejects.toThrow("a bug");
  });

  it("prints JSON with --json", async () => {
    const { raw, cli, out } = await setup();
    const r = report();
    await raw.save(r);
    expect(await cli("list", "--json")).toBe(0);
    expect(JSON.parse(out.join("\n")).map((x: { id: string }) => x.id)).toEqual([r.id]);
    out.length = 0;
    expect(await cli("show", shortRef(r), "--json")).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ id: r.id, message: "The footer says 2025", status: "new" });
  });

  it("shows one report by short ref", async () => {
    const { raw, cli, out } = await setup();
    const r = report({ status: "declined", resolution: "not worth doing" });
    await raw.save(r);
    expect(await cli("show", shortRef(r))).toBe(0);
    const text = out.join("\n");
    for (const part of [r.id, "declined", "not worth doing", "The footer says 2025", "/about", "bug"]) expect(text).toContain(part);
  });

  it("downloads a report's file", async () => {
    const { raw, files, cli, written } = await setup();
    const r = report();
    const stored = await files.save(r.id, [
      { index: 0, kind: "png", contentType: "image/png", extension: "png", bytes: new Uint8Array([137, 80, 78, 71]) },
    ]);
    await raw.save({ ...r, files: stored });
    expect(await cli("file", shortRef(r), "1")).toBe(0);
    expect([...written.keys()]).toEqual([`${shortRef(r)}-1.png`]);
    expect(await cli("file", shortRef(r), "1", "-o", "shot.png")).toBe(0);
    expect(written.get("shot.png")).toEqual(new Uint8Array([137, 80, 78, 71]));
  });

  it("records a decision with reason, actor and links", async () => {
    const { raw, cli } = await setup();
    const r = report();
    await raw.save(r);
    const code = await cli(
      "set-status",
      shortRef(r),
      "in_progress",
      "--resolution",
      "draft PR opened",
      "--reason",
      "small and safe",
      "--actor",
      "agent:devbox",
      "--link",
      "pull-request=https://github.com/example/repo/pull/7",
    );
    expect(code).toBe(0);
    expect(await raw.find(r.id)).toMatchObject({ status: "in_progress", resolution: "draft PR opened" });
    const [event] = await raw.claimPending("agent", 10, new Date(), 60_000);
    expect(JSON.parse(event!.payload).data).toMatchObject({
      actor: "agent:devbox",
      reason: "small and safe",
      links: [{ rel: "pull-request", href: "https://github.com/example/repo/pull/7" }],
    });
  });

  it("reopens a declined report as the person running it", async () => {
    const { raw, cli } = await setup();
    const r = report({ status: "declined", resolution: "not worth doing", resolvedAt: new Date() });
    await raw.save(r);
    expect(await cli("reopen", shortRef(r), "--reason", "worth another look")).toBe(0);
    expect(await raw.find(r.id)).toMatchObject({ status: "new", resolvedAt: null });
    const [event] = await raw.claimPending("agent", 10, new Date(), 60_000);
    expect(JSON.parse(event!.payload).data).toMatchObject({
      previousStatus: "declined",
      status: "new",
      actor: "person:alex",
      reason: "worth another look",
    });
  });

  it("says what is wrong: usage 2, API errors 1", async () => {
    const { cli, err } = await setup();
    expect(await cli()).toBe(2);
    expect(await cli("frobnicate")).toBe(2);
    expect(await cli("show")).toBe(2);
    expect(await cli("set-status", "abcdef12", "in_progress", "--link", "no-equals-sign")).toBe(2);
    err.length = 0;
    expect(await cli("show", "abcdef12")).toBe(1);
    expect(err.join("\n")).toMatch(/not found/i);
    err.length = 0;
    expect(await cli("set-status", "abcdef12", "closed")).toBe(1);
    expect(err.join("\n")).toMatch(/status/i);
  });

  it("answers 2, never a stack trace, for an unknown option or a missing argument", async () => {
    const { cli, err } = await setup();
    expect(await cli("list", "--colour")).toBe(2);
    expect(err.join("\n")).toContain("--colour");
    expect(await cli("show", "--json")).toBe(2);
    expect(await cli("file", "abcdef12", "first")).toBe(2);
    expect(await cli("file", "abcdef12", "0")).toBe(2);
    expect(await cli("set-status", "abcdef12")).toBe(2);
    expect(await cli("list", "--limit")).toBe(2);
  });

  it("keeps a ref inside its own route", async () => {
    const { raw, cli } = await setup();
    const r = report();
    await raw.save(r);
    expect(await cli("show", "../reports")).toBe(1);
    expect(await cli("set-status", "x/status?", "declined")).toBe(1);
    expect(await raw.find(r.id)).toMatchObject({ status: "new" });
  });

  it("says when the token was refused, not that the report is missing", async () => {
    const { raw, cli, err } = await setup({ EARFUL_URL: `${BASE}/`, EARFUL_TOKEN: "nope" });
    const r = report();
    await raw.save(r);
    expect(await cli("show", shortRef(r))).toBe(1);
    expect(err.join("\n")).toMatch(/token/i);
    expect(err.join("\n")).not.toMatch(/not found/i);
  });

  it("needs EARFUL_URL and EARFUL_TOKEN, and reports a refused token", async () => {
    const missing = await setup({ EARFUL_TOKEN: "t" });
    expect(await missing.cli("list")).toBe(2);
    expect(missing.err.join("\n")).toContain("EARFUL_URL");
    const wrong = await setup({ EARFUL_URL: BASE, EARFUL_TOKEN: "nope" });
    expect(await wrong.cli("list")).toBe(1);
    expect(wrong.err.join("\n")).toMatch(/token/i);
  });
});
