// Spam protection (docs/spam.md): the honeypot and the human check, at the service level so every
// way in (the HTTP handler, an app calling the service) gets them; and the Turnstile verifier.
import { describe, expect, it } from "vitest";
import { type ChallengeVerifier, createFeedbackService, inlineDispatcher, turnstileVerifier } from "../src/index.js";
import { MemoryFeedbackStore, RecordingNotifier } from "../src/testing.js";

function service(challenge?: ChallengeVerifier) {
  const store = new MemoryFeedbackStore();
  const notifier = new RecordingNotifier();
  const svc = createFeedbackService({ store, notifiers: [notifier], dispatcher: inlineDispatcher, ...(challenge ? { challenge } : {}) });
  return { svc, store, notifier };
}

describe("honeypot", () => {
  it("a filled website field gets a success with a made-up id; nothing is stored or notified", async () => {
    const { svc, store, notifier } = service();
    const result = await svc.submit({ message: "Cheap followers", website: "https://spam.example" });
    expect(result.ok).toBe(true);
    const id = (result as { id: string }).id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await store.find(id)).toBeNull();
    expect(notifier.notifications).toHaveLength(0);
  });

  it("is decided before the human check, which is never asked", async () => {
    let asked = 0;
    const { svc } = service({ verify: async () => (asked++, true) });
    expect((await svc.submit({ message: "x", website: "y" })).ok).toBe(true);
    expect(asked).toBe(0);
  });

  it("whitespace only is still empty", async () => {
    const { svc, store } = service();
    const result = await svc.submit({ message: "Real", website: "   " });
    expect(await store.find((result as { id: string }).id)).not.toBeNull();
  });
});

describe("human check", () => {
  it("asks the verifier with the token and the visitor's address, and refuses what it refuses", async () => {
    const calls: unknown[] = [];
    const { svc, store } = service({
      verify: async (token, context) => {
        calls.push({ token, context });
        return token === "pass";
      },
    });
    const refused = await svc.submit({ message: "hi", challengeToken: "nope" }, { remoteIp: "203.0.113.7" });
    expect(refused.ok).toBe(false);
    expect((refused as { errors: Record<string, string[]> }).errors.challenge).toEqual(["Please confirm you're a person and try again."]);
    expect(calls).toEqual([{ token: "nope", context: { remoteIp: "203.0.113.7" } }]);
    const ok = await svc.submit({ message: "hi", challengeToken: "pass" });
    expect(await store.find((ok as { id: string }).id)).not.toBeNull();
  });

  it("no token is refused without asking; a verifier that throws is a refusal, not a crash", async () => {
    let asked = 0;
    const { svc } = service({
      verify: async () => {
        asked++;
        throw new Error("Cloudflare down");
      },
    });
    expect((await svc.submit({ message: "hi" })).ok).toBe(false);
    expect(asked).toBe(0);
    expect((await svc.submit({ message: "hi", challengeToken: "t" })).ok).toBe(false);
    expect(asked).toBe(1);
  });

  it("invalid reports are refused for what is wrong with them, before any network call", async () => {
    let asked = 0;
    const { svc } = service({ verify: async () => (asked++, true) });
    const result = await svc.submit({ message: "", challengeToken: "pass" });
    expect((result as { errors: Record<string, string[]> }).errors.message).toBeDefined();
    expect(asked).toBe(0);
  });
});

describe("turnstileVerifier", () => {
  function fakeFetch(answer: object | Error) {
    const calls: { url: string; body: URLSearchParams }[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
      if (answer instanceof Error) throw answer;
      return Response.json(answer);
    };
    return { calls, fetch: fetch as typeof globalThis.fetch };
  }

  it("asks Cloudflare's siteverify with the secret, the token and the visitor's address", async () => {
    const f = fakeFetch({ success: true, hostname: "shop.example" });
    const v = turnstileVerifier({ secret: "0x4AAA-secret", fetch: f.fetch });
    expect(await v.verify("tok", { remoteIp: "203.0.113.7" })).toBe(true);
    expect(f.calls[0]?.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(Object.fromEntries(f.calls[0]!.body)).toEqual({ secret: "0x4AAA-secret", response: "tok", remoteip: "203.0.113.7" });
  });

  it("refuses what Cloudflare refuses, a token solved on another site, and any failure to ask", async () => {
    expect(await turnstileVerifier({ secret: "s", fetch: fakeFetch({ success: false }).fetch }).verify("t", {})).toBe(false);
    const elsewhere = turnstileVerifier({
      secret: "s",
      hostnames: ["shop.example"],
      fetch: fakeFetch({ success: true, hostname: "evil.example" }).fetch,
    });
    expect(await elsewhere.verify("t", {})).toBe(false);
    const ours = turnstileVerifier({
      secret: "s",
      hostnames: ["shop.example"],
      fetch: fakeFetch({ success: true, hostname: "shop.example" }).fetch,
    });
    expect(await ours.verify("t", {})).toBe(true);
    const anyHost = turnstileVerifier({
      secret: "s",
      hostnames: [],
      fetch: fakeFetch({ success: true, hostname: "anything.example" }).fetch,
    });
    expect(await anyHost.verify("t", {}), "an empty list restricts nothing").toBe(true);
    expect(await turnstileVerifier({ secret: "s", fetch: fakeFetch(new Error("offline")).fetch }).verify("t", {})).toBe(false);
  });

  it("needs a secret, and never sends an empty token", async () => {
    expect(() => turnstileVerifier({ secret: "" })).toThrow(/secret/);
    const f = fakeFetch({ success: true });
    expect(await turnstileVerifier({ secret: "s", fetch: f.fetch }).verify("", {})).toBe(false);
    expect(f.calls).toHaveLength(0);
  });
});
