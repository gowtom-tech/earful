import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CAPTURE_EVENT, CLOSE_EVENT, defineEarful, type EarfulElement, openFeedback, SENT_EVENT } from "../src/index.js";

beforeAll(() => defineEarful("earful-test"));
afterEach(() => document.body.replaceChildren());

type Call = { url: string; init: RequestInit };

function mount(responses: Response[] = [new Response(JSON.stringify({ id: "abc" }), { status: 202 })], attrs: Record<string, string> = {}) {
  const el = document.createElement("earful-test") as EarfulElement;
  el.setAttribute("endpoint", "/api/feedback");
  el.setAttribute("page", "/pricing");
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  const calls: Call[] = [];
  el.fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return responses.shift() ?? new Response("{}", { status: 500 });
  }) as unknown as typeof fetch;
  document.body.append(el);
  const root = el.shadowRoot as ShadowRoot;
  const q = <T extends HTMLElement>(s: string) => root.querySelector(s) as T;
  return { el, calls, q, root };
}

function type(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function submit(q: <T extends HTMLElement>(s: string) => T) {
  q<HTMLFormElement>("[data-form]").dispatchEvent(new Event("submit", { cancelable: true }));
  for (let i = 0; i < 5; i++) await flush();
}

describe("<earful-feedback>", () => {
  it("shows a Feedback tab and opens the form on click", () => {
    const { q } = mount();
    expect(q("[data-tab]").textContent).toBe("Feedback");
    expect(q("[part=panel]").hidden).toBe(true);
    q("[data-tab]").click();
    expect(q("[part=panel]").hidden).toBe(false);
    expect(q("[data-tab]").hidden).toBe(true);
    expect(q("[data-heading]").textContent).toBe("Send us feedback");
  });

  it("offers bug, idea and other, bug first", () => {
    const { el, root } = mount();
    el.open();
    const radios = [...root.querySelectorAll<HTMLInputElement>("input[name=category]")];
    expect(radios.map((r) => [r.value, r.checked])).toEqual([
      ["bug", true],
      ["idea", false],
      ["other", false],
    ]);
  });

  it("keeps Send disabled until there is a message", () => {
    const { el, q } = mount();
    el.open();
    expect(q<HTMLButtonElement>("[data-submit]").disabled).toBe(true);
    type(q("[data-message]"), "  ");
    expect(q<HTMLButtonElement>("[data-submit]").disabled).toBe(true);
    type(q("[data-message]"), "It broke");
    expect(q<HTMLButtonElement>("[data-submit]").disabled).toBe(false);
  });

  it("sends JSON without files, then thanks the visitor and fires the sent event", async () => {
    const { el, q, root, calls } = mount();
    const sent = vi.fn();
    el.addEventListener(SENT_EVENT, (e) => sent((e as CustomEvent).detail));
    el.open();
    root.querySelector<HTMLInputElement>("input[value=idea]")?.click();
    type(q("[data-message]"), "  Dark mode please ");
    type(q("[data-email]"), "me@example.com");
    await submit(q);
    expect(calls[0]?.url).toBe("/api/feedback");
    expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      category: "idea",
      message: "Dark mode please",
      contactEmail: "me@example.com",
      page: "/pricing",
    });
    expect(q("[data-sent]").hidden).toBe(false);
    expect(q("[data-form]").hidden).toBe(true);
    expect(sent).toHaveBeenCalledWith({ id: "abc" });
    expect(q<HTMLTextAreaElement>("[data-message]").value).toBe("");
  });

  it("sends multipart with the attached files", async () => {
    const { el, q, calls } = mount();
    el.open();
    const input = q<HTMLInputElement>("[data-file]");
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    Object.defineProperty(input, "files", { value: [png], configurable: true });
    input.dispatchEvent(new Event("change"));
    expect(q("[data-previews]").children).toHaveLength(1);
    type(q("[data-message]"), "see picture");
    await submit(q);
    const body = calls[0]?.init.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.get("message")).toBe("see picture");
    expect(body.get("category")).toBe("bug");
    expect((body.getAll("files")[0] as File).name).toBe("shot.png");
    expect(body.has("contactEmail")).toBe(false);
  });

  function attachPng(q: <T extends HTMLElement>(s: string) => T) {
    const input = q<HTMLInputElement>("[data-file]");
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    Object.defineProperty(input, "files", { value: [png], configurable: true });
    input.dispatchEvent(new Event("change"));
  }

  it("sends the words alone when the server is too busy for files, and says the pictures were not sent", async () => {
    const { el, q, calls } = mount([
      new Response(JSON.stringify({ errors: { request: ["busy"] } }), { status: 429 }),
      new Response(JSON.stringify({ id: "abc" }), { status: 202 }),
    ]);
    el.open();
    attachPng(q);
    type(q("[data-message]"), "see picture");
    await submit(q);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.init.body).toBeInstanceOf(FormData);
    expect(new Headers(calls[1]?.init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ category: "bug", message: "see picture", page: "/pricing" });
    expect(q("[data-sent]").hidden).toBe(false);
    expect(q("[data-thanks]").textContent).toBe(
      "Thank you. We read every message, and if you left an email we will get back to you. " +
        "Your message reached us, but your pictures could not be sent this time.",
    );
    expect(q("[data-previews]").children).toHaveLength(0);
  });

  it("shows the plain thanks again after a report whose pictures were dropped", async () => {
    const { el, q } = mount([
      new Response("{}", { status: 429 }),
      new Response(JSON.stringify({ id: "a" }), { status: 202 }),
      new Response(JSON.stringify({ id: "b" }), { status: 202 }),
    ]);
    el.open();
    attachPng(q);
    type(q("[data-message]"), "one");
    await submit(q);
    el.close();
    el.open();
    type(q("[data-message]"), "two");
    await submit(q);
    expect(q("[data-thanks]").textContent).toBe("Thank you. We read every message, and if you left an email we will get back to you.");
  });

  it("explains the rate limit when the words alone are refused too", async () => {
    const { el, q, calls } = mount([new Response("{}", { status: 429 }), new Response("{}", { status: 429 })]);
    el.open();
    attachPng(q);
    type(q("[data-message]"), "see picture");
    await submit(q);
    expect(calls).toHaveLength(2);
    expect(q("[data-error]").textContent).toBe("That's a lot of feedback in a short time. Please try again in a minute.");
    expect(q("[data-previews]").children).toHaveLength(1);
  });

  it("does not resend a report without files after a 429", async () => {
    const { el, q, calls } = mount([new Response("{}", { status: 429 })]);
    el.open();
    type(q("[data-message]"), "words");
    await submit(q);
    expect(calls).toHaveLength(1);
  });

  it("refuses files the server would refuse, before sending", () => {
    const { el, q } = mount();
    el.open();
    const input = q<HTMLInputElement>("[data-file]");
    const svg = new File(["<svg/>"], "x.svg", { type: "image/svg+xml" });
    Object.defineProperty(input, "files", { value: [svg], configurable: true });
    input.dispatchEvent(new Event("change"));
    expect(q("[data-attach-error]").hidden).toBe(false);
    expect(q("[data-attach-error]").textContent).toContain("Only pictures");
    expect(q("[data-previews]").children).toHaveLength(0);
  });

  it("removes an attached file", () => {
    const { el, q } = mount();
    el.open();
    const input = q<HTMLInputElement>("[data-file]");
    Object.defineProperty(input, "files", { value: [new File([new Uint8Array(4)], "a.png", { type: "image/png" })], configurable: true });
    input.dispatchEvent(new Event("change"));
    q<HTMLButtonElement>(".remove").click();
    expect(q("[data-previews]").children).toHaveLength(0);
  });

  it("adds pasted pictures", () => {
    const { el, q } = mount();
    el.open();
    const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    const png = new File([new Uint8Array(4)], "image.png", { type: "image/png" });
    Object.defineProperty(event, "clipboardData", { value: { files: [png] } });
    q("[data-form]").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(q("[data-previews]").children).toHaveLength(1);
  });

  it.each([
    [400, { errors: { contactEmail: ["That doesn't look like an email address."] } }, "That doesn't look like an email address."],
    [429, { errors: { request: ["x"] } }, "That's a lot of feedback in a short time. Please try again in a minute."],
    [413, {}, "Those files are too large to send. Try a shorter recording."],
    [500, {}, "We could not send that just now. Please try again in a moment."],
  ])("explains a %i", async (status, body, message) => {
    const { el, q } = mount([new Response(JSON.stringify(body), { status })]);
    el.open();
    type(q("[data-message]"), "x");
    await submit(q);
    expect(q("[data-error]").textContent).toBe(message);
    expect(q("[data-form]").hidden).toBe(false);
  });

  it("explains a network failure", async () => {
    const { el, q } = mount();
    el.fetcher = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    el.open();
    type(q("[data-message]"), "x");
    await submit(q);
    expect(q("[data-error]").textContent).toBe("We could not send that just now. Please try again in a moment.");
  });

  it("closes on Escape and resets after a sent report", async () => {
    const { el, q } = mount();
    el.open();
    type(q("[data-message]"), "x");
    await submit(q);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(el.isOpen).toBe(false);
    el.open();
    expect(q("[data-form]").hidden).toBe(false);
  });

  it("fires the close event once each time the form closes, however it closes", async () => {
    const { el, q } = mount();
    let closes = 0;
    document.addEventListener(CLOSE_EVENT, () => closes++);
    expect(CLOSE_EVENT).toBe("earful:close");

    el.close();
    expect(closes).toBe(0);

    el.open();
    q("[data-close]").click();
    expect(closes).toBe(1);

    el.open();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(closes).toBe(2);

    el.open();
    type(q("[data-message]"), "x");
    await submit(q);
    expect(closes).toBe(2);
    q("[data-close-sent]").click();
    expect(closes).toBe(3);

    el.close();
    expect(closes).toBe(3);
  });

  it("opens from the window event, for other parts of the page", () => {
    const { el } = mount();
    openFeedback();
    expect(el.isOpen).toBe(true);
  });

  it("can be reworded and given other categories", () => {
    const { el, q, root } = mount();
    el.strings = { ...el.strings, tab: "Retour", heading: "Votre avis" };
    el.categories = [
      { value: "question", label: "Question" },
      { value: "other", label: "Autre" },
    ];
    el.open();
    expect(q("[data-tab]").textContent).toBe("Retour");
    expect(q("[data-heading]").textContent).toBe("Votre avis");
    expect(root.querySelectorAll("input[name=category]")).toHaveLength(2);
  });

  it("sends extra request options such as a CSRF header", async () => {
    const { el, q, calls } = mount();
    el.requestInit = { headers: { "x-csrf-token": "t0k" } };
    el.open();
    type(q("[data-message]"), "x");
    await submit(q);
    expect(new Headers(calls[0]?.init.headers).get("x-csrf-token")).toBe("t0k");
  });

  it("shows each category's placeholder in the message box", () => {
    const { el, q, root } = mount();
    el.categories = [
      { value: "bug", label: "Bug", placeholder: "What happened?" },
      { value: "idea", label: "Idea" },
    ];
    el.open();
    expect(q<HTMLTextAreaElement>("[data-message]").placeholder).toBe("What happened?");
    root.querySelector<HTMLInputElement>("input[value=idea]")?.click();
    expect(q<HTMLTextAreaElement>("[data-message]").placeholder).toBe("");
    root.querySelector<HTMLInputElement>("input[value=bug]")?.click();
    expect(q<HTMLTextAreaElement>("[data-message]").placeholder).toBe("What happened?");
  });

  it("has no backdrop unless it is modal", () => {
    const { el, q } = mount();
    el.open();
    expect(q("[part=backdrop]").hidden).toBe(true);
    expect(q("[part=panel]").hasAttribute("aria-modal")).toBe(false);
  });

  it("as a modal, dims the page and closes when the backdrop is clicked", () => {
    const { el, q } = mount(undefined, { modal: "" });
    expect(q("[part=backdrop]").hidden).toBe(true);
    el.open();
    expect(q("[part=backdrop]").hidden).toBe(false);
    expect(q("[part=panel]").getAttribute("aria-modal")).toBe("true");
    q("[part=backdrop]").click();
    expect(el.isOpen).toBe(false);
    expect(q("[part=backdrop]").hidden).toBe(true);
  });

  it("as a modal, keeps the form open while a report is sending", async () => {
    let answer: (r: Response) => void = () => {};
    const { el, q } = mount(undefined, { modal: "" });
    el.fetcher = (() => new Promise<Response>((resolve) => (answer = resolve))) as unknown as typeof fetch;
    el.open();
    type(q("[data-message]"), "slow network");
    q<HTMLFormElement>("[data-form]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    q("[part=backdrop]").click();
    expect(el.isOpen).toBe(true);
    answer(new Response(JSON.stringify({ id: "x" }), { status: 202 }));
    for (let i = 0; i < 5; i++) await flush();
    expect(q("[data-sent]").hidden).toBe(false);
  });

  it("hides capture buttons when the browser cannot capture, or when turned off", () => {
    const { q } = mount(undefined, { capture: "off" });
    expect(q("[data-shot]").hidden).toBe(true);
    expect(q("[data-record]").hidden).toBe(true);
  });

  describe("while recording", () => {
    // jsdom has no screen capture: a fake share that ends when stopped, and a recorder that hands
    // over one chunk when stopped, are enough to drive the widget through a recording.
    function fakeCapture() {
      const track = Object.assign(new EventTarget(), { stop: vi.fn() });
      const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
      vi.stubGlobal(
        "MediaRecorder",
        class {
          static isTypeSupported = () => true;
          state = "inactive";
          ondataavailable: ((e: { data: Blob }) => void) | null = null;
          onstop: (() => void) | null = null;
          start() {
            this.state = "recording";
          }
          stop() {
            this.state = "inactive";
            this.ondataavailable?.({ data: new Blob(["x"], { type: "video/webm" }) });
            this.onstop?.();
          }
        },
      );
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getDisplayMedia: vi.fn(async () => stream) },
      });
    }

    afterEach(() => vi.unstubAllGlobals());

    async function startRecording() {
      fakeCapture();
      const m = mount();
      m.el.open();
      m.q<HTMLButtonElement>("[data-record]").click();
      for (let i = 0; i < 5; i++) await flush();
      return m;
    }

    it("offers a tab or window, never the whole screen, where the browser can leave it out", async () => {
      await startRecording();
      expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledWith(
        expect.objectContaining({
          video: expect.objectContaining({ displaySurface: "browser" }),
          audio: false,
          preferCurrentTab: true,
          selfBrowserSurface: "include",
          surfaceSwitching: "exclude",
          monitorTypeSurfaces: "exclude",
        }),
      );
    });

    it("says that leaving or reloading the page ends the recording", async () => {
      const { q } = await startRecording();

      expect(q("[data-pill]").hidden).toBe(false);
      expect(q("[data-pill-hint]").textContent).toBe("Stay on this page while recording. Leaving or reloading it ends the recording.");
    });

    it("asks the browser to confirm before the page is left, and only while recording", async () => {
      const { q } = await startRecording();
      const leaving = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(leaving);
      expect(leaving.defaultPrevented).toBe(true);

      q<HTMLButtonElement>("[data-stop]").click();
      for (let i = 0; i < 5; i++) await flush();
      const later = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(later);
      expect(later.defaultPrevented).toBe(false);
    });

    it("tells the host page when a recording starts and ends, so it can keep the widget mounted", async () => {
      fakeCapture();
      const { el, q } = mount();
      const seen: string[] = [];
      el.addEventListener(CAPTURE_EVENT, (e) => seen.push((e as CustomEvent<{ capture: string }>).detail.capture));
      el.open();
      q<HTMLButtonElement>("[data-record]").click();
      for (let i = 0; i < 5; i++) await flush();
      q<HTMLButtonElement>("[data-stop]").click();
      for (let i = 0; i < 5; i++) await flush();

      expect(seen).toEqual(["recording", "none"]);
      expect(el.isCapturing).toBe(false);
    });
  });

  // Spam protection (docs/spam.md): a honeypot people never see, and an optional human check whose
  // token the app supplies (e.g. Cloudflare Turnstile, often invisible).
  describe("spam protection", () => {
    const json = (call: Call | undefined) => JSON.parse(String(call?.init.body));

    it("has a honeypot field that people never see, reach or autofill, and sends it only when filled", async () => {
      const { el, calls, q, root } = mount([
        new Response(JSON.stringify({ id: "a" }), { status: 202 }),
        new Response(JSON.stringify({ id: "b" }), { status: 202 }),
      ]);
      el.open();
      const trap = root.querySelector<HTMLInputElement>("input[name=website]");
      expect(trap).not.toBeNull();
      expect(trap?.tabIndex).toBe(-1);
      expect(trap?.getAttribute("autocomplete")).toBe("off");
      expect(trap?.closest("[aria-hidden=true]")).not.toBeNull();
      type(q("[data-message]"), "The map is blank");
      await submit(q);
      expect(json(calls[0])).not.toHaveProperty("website");

      el.open();
      type(q("[data-message]"), "Cheap followers");
      type(trap as HTMLInputElement, "https://spam.example");
      await submit(q);
      expect(json(calls[1]).website).toBe("https://spam.example");
    });

    it("asks the app for a human-check token before each send and sends it", async () => {
      const { el, calls, q } = mount();
      let asked = 0;
      el.challenge = async () => `token-${++asked}`;
      el.open();
      type(q("[data-message]"), "Checkout fails");
      await submit(q);
      expect(asked).toBe(1);
      expect(json(calls[0]).challengeToken).toBe("token-1");
    });

    it("gets a fresh token for the words-alone retry: tokens are single use", async () => {
      const { el, calls, q } = mount([new Response("{}", { status: 429 }), new Response(JSON.stringify({ id: "a" }), { status: 202 })]);
      let asked = 0;
      el.challenge = async () => `token-${++asked}`;
      el.open();
      type(q("[data-message]"), "With a picture");
      attachPng(q);
      await submit(q);
      expect(calls).toHaveLength(2);
      expect((calls[0]!.init.body as FormData).get("challengeToken")).toBe("token-1");
      expect(json(calls[1]).challengeToken).toBe("token-2");
    });

    it("sends without a token when the check fails, and shows the server's refusal", async () => {
      const refusal = {
        type: "https://tools.ietf.org/html/rfc9110#section-15.5.1",
        title: "Invalid",
        status: 400,
        errors: { challenge: ["Please confirm you're a person and try again."] },
      };
      const { el, calls, q } = mount([
        new Response(JSON.stringify(refusal), { status: 400, headers: { "content-type": "application/problem+json" } }),
      ]);
      el.challenge = async () => {
        throw new Error("challenge script blocked");
      };
      el.open();
      type(q("[data-message]"), "hi");
      await submit(q);
      expect(json(calls[0])).not.toHaveProperty("challengeToken");
      expect(q("[data-error]").textContent).toContain("Please confirm you're a person");
    });
  });
});
