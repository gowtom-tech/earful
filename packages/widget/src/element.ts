import { DEFAULT_LIMITS, type Limits } from "@earful-dev/core/rules";
import {
  ACCEPT,
  attachmentProblem,
  canCaptureScreen,
  captureScreenshot,
  isCancel,
  kindOf,
  type Recording,
  startScreenRecording,
} from "./attachments.js";
import { type Report, sendReport } from "./send.js";
import { STYLES } from "./styles.js";

/** Every visible word, so a host can translate or reword the widget. */
export const DEFAULT_STRINGS = {
  tab: "Feedback",
  heading: "Send us feedback",
  close: "Close",
  categoriesLegend: "What is it about?",
  messageLabel: "What happened?",
  attachFile: "Attach a file",
  screenshot: "Screenshot",
  record: "Record ({seconds} s)",
  attachHint: "Optional: a picture or a short video of what you saw. You can also paste a screenshot.",
  emailLabel: "Your email",
  emailHint: "(optional, so we can reply)",
  send: "Send feedback",
  sending: "Sending…",
  thanks: "Thank you. We read every message, and if you left an email we will get back to you.",
  filesDropped: "Your message reached us, but your pictures could not be sent this time.",
  recording: "Recording {seconds}s of {max}s",
  recordingHint: "Stay on this page while recording. Leaving or reloading it ends the recording.",
  stop: "Stop",
  remove: "Remove {name}",
  screenshotName: "Screenshot",
  recordingName: "Recording",
  screenshotFailed: "The screenshot could not be taken. You can attach one instead.",
  recordingFailed: "The recording could not be made. You can attach one instead.",
  rateLimited: "That's a lot of feedback in a short time. Please try again in a minute.",
  tooLarge: "Those files are too large to send. Try a shorter recording.",
  invalid: "Please check the message and email address and try again.",
  failed: "We could not send that just now. Please try again in a moment.",
};

export type WidgetStrings = typeof DEFAULT_STRINGS;

export interface Category {
  value: string;
  label: string;
  /** Shown in the empty message box while this category is chosen. */
  placeholder?: string;
}

export const DEFAULT_CATEGORIES: readonly Category[] = [
  { value: "bug", label: "Something's broken" },
  { value: "idea", label: "An idea" },
  { value: "other", label: "Other" },
];

/**
 * Fired on the element when a screen capture starts and ends: `detail.capture` is "screenshot",
 * "recording" or "none". A host that unmounts the widget on some pages (a single-page app hiding
 * it on certain routes) should keep it mounted until "none", or the recording is lost.
 */
export const CAPTURE_EVENT = "earful:capture";
/** Fired on the element after a report is accepted; `detail.id` is the report's id. */
export const SENT_EVENT = "earful:sent";
/** Dispatch this on `window` to open the widget from anywhere (a menu item, an error page). */
export const OPEN_EVENT = "earful:open";
/** Fired on the element each time the form closes, however it closes; no detail. */
export const CLOSE_EVENT = "earful:close";

type Capture = "none" | "screenshot" | "recording";

const fill = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));

type HtmlPolicy = { createHTML(html: string): string };
let htmlPolicy: HtmlPolicy | undefined;
/**
 * The template, through a Trusted Types policy named "earful" where the page enforces them
 * (require-trusted-types-for 'script'). Created once: a second policy of one name is refused. The
 * template is fixed text, never visitor or server text.
 */
function trustedTemplate(): string {
  const tt = (globalThis as { trustedTypes?: { createPolicy(name: string, rules: HtmlPolicy): HtmlPolicy } }).trustedTypes;
  htmlPolicy ??= tt?.createPolicy("earful", { createHTML: (html) => html });
  return htmlPolicy ? htmlPolicy.createHTML(TEMPLATE) : TEMPLATE;
}

const TEMPLATE = `
<button type="button" part="tab" class="tab" data-tab></button>
<div part="backdrop" class="backdrop" data-backdrop hidden></div>
<div part="panel" class="panel" role="dialog" aria-labelledby="earful-title" hidden>
  <div class="head">
    <h2 id="earful-title" data-heading></h2>
    <button type="button" class="icon" data-close><span aria-hidden="true">×</span></button>
  </div>
  <form data-form novalidate>
    <fieldset class="cats" data-cats><legend class="sr" data-legend></legend></fieldset>
    <label class="field"><span data-message-label></span><textarea name="message" rows="4" required data-message></textarea></label>
    <div class="attach">
      <div class="row">
        <label class="btn"><span data-attach-label></span><input type="file" multiple class="sr" data-file></label>
        <button type="button" class="btn" data-shot hidden></button>
        <button type="button" class="btn" data-record hidden></button>
      </div>
      <p class="hint" data-attach-hint></p>
      <ul class="previews" data-previews></ul>
      <p class="error small" role="alert" data-attach-error hidden></p>
    </div>
    <label class="field"><span><span data-email-label></span> <small data-email-hint></small></span><input type="email" name="contactEmail" autocomplete="email" data-email></label>
    <div class="trap" aria-hidden="true"><label>Website <input type="text" name="website" tabindex="-1" autocomplete="off" data-website></label></div>
    <p class="error" role="alert" data-error hidden></p>
    <button type="submit" class="primary" data-submit></button>
  </form>
  <div class="sent" data-sent hidden>
    <p data-thanks></p>
    <button type="button" class="primary" data-close-sent></button>
  </div>
</div>
<div class="pill" role="status" data-pill hidden>
  <span class="dot" aria-hidden="true"></span>
  <span class="pill-text"><span data-pill-text></span><span class="pill-hint" data-pill-hint></span></span>
  <button type="button" data-stop></button>
</div>`;

/**
 * `<earful-feedback endpoint="/api/feedback">`: a slim tab on the right edge that opens a short
 * form. Attributes: `endpoint` (required), `page` (defaults to location.pathname), `capture="off"`
 * to hide the screenshot and record buttons, `max-recording-seconds` (default 30), `modal` to
 * centre the form over a backdrop that closes it when clicked. Properties:
 * `strings`, `categories`, `limits`, `requestInit` (extra headers such as a CSRF token), `fetcher`.
 * Theme with CSS custom properties (`--earful-accent`, `--earful-font`, ...) or `::part(tab)`,
 * `::part(panel)` and `::part(backdrop)`.
 */
/**
 * `HTMLElement` where there is a DOM; a stand-in on the server (Next.js renders client components
 * there first), so importing this module never throws. The element is only ever defined in a browser.
 */
const ElementBase: typeof HTMLElement = typeof HTMLElement === "undefined" ? (class {} as unknown as typeof HTMLElement) : HTMLElement;

export class EarfulElement extends ElementBase {
  static observedAttributes = ["capture", "max-recording-seconds", "modal"];

  strings: WidgetStrings = { ...DEFAULT_STRINGS };
  categories: readonly Category[] = DEFAULT_CATEGORIES;
  limits: Limits = DEFAULT_LIMITS;
  requestInit: RequestInit = {};
  fetcher: typeof fetch = (...args) => globalThis.fetch(...args);
  /**
   * An optional human check (docs/spam.md): called before each send (tokens are single use), its
   * token goes with the report as `challengeToken`. A throw or an empty token sends without one, and
   * the visitor sees the server's refusal. E.g. an invisible Cloudflare Turnstile widget's token.
   */
  challenge: (() => Promise<string | null | undefined>) | null = null;

  #root: ShadowRoot;
  #files: File[] = [];
  #urls: string[] = [];
  #capture: Capture = "none";
  #recording: Recording | null = null;
  #sending = false;
  #built = false;
  #canCapture = canCaptureScreen();

  constructor() {
    super();
    this.#root = this.attachShadow({ mode: "open" });
  }

  connectedCallback() {
    if (!this.#built) this.#build();
    window.addEventListener(OPEN_EVENT, this.#onOpenEvent);
    window.addEventListener("keydown", this.#onKey);
  }

  disconnectedCallback() {
    window.removeEventListener(OPEN_EVENT, this.#onOpenEvent);
    window.removeEventListener("keydown", this.#onKey);
    window.removeEventListener("beforeunload", this.#onLeave);
    // Never leave the screen shared behind.
    this.#recording?.stop();
  }

  attributeChangedCallback() {
    if (!this.#built) return;
    this.#applyCaptureButtons();
    this.#applyModal();
  }

  /** Whether a screenshot or recording is in progress (the share prompt included). */
  get isCapturing(): boolean {
    return this.#capture !== "none";
  }

  /** Whether the form is showing. */
  get isOpen(): boolean {
    return !this.#q("[part=panel]").hidden;
  }

  open() {
    if (!this.#built) this.#build();
    this.#applyStrings();
    this.#q("[part=panel]").hidden = false;
    this.#q("[data-tab]").hidden = true;
    this.#applyModal();
    if (!this.#q("[data-form]").hidden) this.#q<HTMLTextAreaElement>("[data-message]").focus();
  }

  close() {
    const wasOpen = this.isOpen;
    this.#q("[part=panel]").hidden = true;
    this.#q("[data-backdrop]").hidden = true;
    this.#q("[data-tab]").hidden = false;
    // A sent report resets, so reopening shows the form again.
    if (!this.#q("[data-sent]").hidden) this.#showForm();
    this.#q<HTMLButtonElement>("[data-tab]").focus();
    if (wasOpen) this.dispatchEvent(new CustomEvent(CLOSE_EVENT, { bubbles: true, composed: true }));
  }

  #q<T extends HTMLElement = HTMLElement>(selector: string): T {
    const found = this.#root.querySelector<T>(selector);
    if (!found) throw new Error(`earful: missing ${selector}`);
    return found;
  }

  #build() {
    this.#built = true;
    // A constructed stylesheet is not inline style, so a strict CSP (style-src 'self') keeps it; the
    // panel's hiding during capture and the honeypot's hiding depend on it. <style> is the fallback.
    const root = this.#root as Partial<ShadowRoot> & ShadowRoot;
    if (root.adoptedStyleSheets) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLES);
      root.adoptedStyleSheets = [sheet];
    } else root.append(Object.assign(document.createElement("style"), { textContent: STYLES }));
    const template = document.createElement("template");
    template.innerHTML = trustedTemplate();
    this.#root.append(template.content.cloneNode(true));

    this.#q("[data-tab]").addEventListener("click", () => this.open());
    this.#q("[data-close]").addEventListener("click", () => this.close());
    this.#q("[data-close-sent]").addEventListener("click", () => this.close());
    this.#q("[data-stop]").addEventListener("click", () => this.#recording?.stop());
    // A click beside a modal form closes it, unless that would drop a report on its way out.
    this.#q("[data-backdrop]").addEventListener("click", () => {
      if (!this.#sending && this.#capture === "none") this.close();
    });
    this.#q("[data-cats]").addEventListener("change", () => this.#applyPlaceholder());
    this.#q("[data-form]").addEventListener("submit", (e) => {
      e.preventDefault();
      void this.#submit();
    });
    this.#q("[data-form]").addEventListener("paste", (e) => this.#onPaste(e as ClipboardEvent));
    this.#q<HTMLTextAreaElement>("[data-message]").addEventListener("input", () => this.#updateSubmit());
    const input = this.#q<HTMLInputElement>("[data-file]");
    input.accept = ACCEPT;
    input.addEventListener("change", () => {
      this.#addFiles(Array.from(input.files ?? []));
      input.value = "";
    });
    this.#q("[data-shot]").addEventListener("click", () => void this.#screenshot());
    this.#q("[data-record]").addEventListener("click", () => void this.#record());
    this.#applyStrings();
    this.#applyCaptureButtons();
    this.#updateSubmit();
  }

  #applyStrings() {
    const s = this.strings;
    const text: [string, string][] = [
      ["[data-tab]", s.tab],
      ["[data-heading]", s.heading],
      ["[data-legend]", s.categoriesLegend],
      ["[data-message-label]", s.messageLabel],
      ["[data-attach-label]", s.attachFile],
      ["[data-shot]", s.screenshot],
      ["[data-record]", fill(s.record, { seconds: this.#maxSeconds })],
      ["[data-attach-hint]", s.attachHint],
      ["[data-email-label]", s.emailLabel],
      ["[data-email-hint]", s.emailHint],
      ["[data-thanks]", s.thanks],
      ["[data-close-sent]", s.close],
      ["[data-stop]", s.stop],
    ];
    for (const [selector, value] of text) this.#q(selector).textContent = value;
    this.#q("[data-close]").setAttribute("aria-label", s.close);
    this.#q<HTMLTextAreaElement>("[data-message]").maxLength = this.limits.maxMessageLength;
    this.#renderCategories();
    this.#updateSubmit();
  }

  #renderCategories() {
    const fieldset = this.#q("[data-cats]");
    const current = this.#root.querySelector<HTMLInputElement>("input[name=category]:checked")?.value ?? this.categories[0]?.value;
    for (const old of fieldset.querySelectorAll("label")) old.remove();
    for (const category of this.categories) {
      const label = document.createElement("label");
      label.className = "chip";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "category";
      radio.value = category.value;
      radio.className = "sr";
      radio.checked = category.value === current;
      label.append(radio, document.createTextNode(category.label));
      fieldset.append(label);
    }
    this.#applyPlaceholder();
  }

  #applyPlaceholder() {
    const current = this.#root.querySelector<HTMLInputElement>("input[name=category]:checked")?.value;
    this.#q<HTMLTextAreaElement>("[data-message]").placeholder = this.categories.find((c) => c.value === current)?.placeholder ?? "";
  }

  #applyModal() {
    const modal = this.hasAttribute("modal");
    const panel = this.#q("[part=panel]");
    if (modal) panel.setAttribute("aria-modal", "true");
    else panel.removeAttribute("aria-modal");
    this.#q("[data-backdrop]").hidden = !modal || panel.hidden;
  }

  get #maxSeconds(): number {
    const value = Number(this.getAttribute("max-recording-seconds"));
    return Number.isFinite(value) && value > 0 ? value : 30;
  }

  #applyCaptureButtons() {
    const show = this.#canCapture && this.getAttribute("capture") !== "off";
    this.#q("[data-shot]").hidden = !show;
    this.#q("[data-record]").hidden = !show;
  }

  #updateSubmit() {
    const button = this.#q<HTMLButtonElement>("[data-submit]");
    button.textContent = this.#sending ? this.strings.sending : this.strings.send;
    button.disabled = this.#sending || !this.#q<HTMLTextAreaElement>("[data-message]").value.trim();
  }

  #showError(selector: "[data-error]" | "[data-attach-error]", message: string | null) {
    const el = this.#q(selector);
    el.textContent = message ?? "";
    el.hidden = !message;
  }

  #addFiles(added: File[]) {
    if (!added.length) return;
    const next = [...this.#files, ...added];
    const problem = attachmentProblem(next, this.limits);
    this.#showError("[data-attach-error]", problem);
    if (!problem) this.#setFiles(next);
  }

  #setFiles(files: File[]) {
    for (const url of this.#urls) URL.revokeObjectURL(url);
    this.#files = files;
    this.#urls = [];
    const list = this.#q("[data-previews]");
    list.replaceChildren();
    for (const file of files) {
      const url = URL.createObjectURL(file);
      this.#urls.push(url);
      const item = document.createElement("li");
      const preview = kindOf(file) === "video" ? document.createElement("video") : document.createElement("img");
      preview.src = url;
      if (preview instanceof HTMLVideoElement) {
        preview.muted = true;
        preview.playsInline = true;
      } else {
        preview.alt = "";
      }
      const name = this.#label(file);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove";
      remove.setAttribute("aria-label", fill(this.strings.remove, { name }));
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        this.#setFiles(this.#files.filter((f) => f !== file));
        this.#showError("[data-attach-error]", null);
      });
      item.append(preview, remove);
      list.append(item);
    }
  }

  #label(file: File) {
    if (file.name === "screenshot.png") return this.strings.screenshotName;
    if (file.name === "recording.webm") return this.strings.recordingName;
    return file.name;
  }

  #onPaste(e: ClipboardEvent) {
    const pasted = Array.from(e.clipboardData?.files ?? []).filter((f) => kindOf(f) === "image");
    if (!pasted.length) return;
    e.preventDefault();
    this.#addFiles(pasted);
  }

  /** The panel steps out of the way while the screen is captured, so it is not in the picture. */
  #setCapture(capture: Capture, seconds = 0) {
    const changed = capture !== this.#capture;
    this.#capture = capture;
    if (changed) {
      // A recording lives in this page: leaving or reloading it ends the recording and loses the
      // clip, so the browser asks first ("Leave site?"), and the host hears when it starts and ends.
      if (capture === "recording") window.addEventListener("beforeunload", this.#onLeave);
      else window.removeEventListener("beforeunload", this.#onLeave);
      this.dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail: { capture }, bubbles: true, composed: true }));
    }
    const panel = this.#q("[part=panel]");
    panel.classList.toggle("capturing", capture !== "none");
    // The backdrop steps aside too, or it would dim the screenshot.
    this.#q("[data-backdrop]").classList.toggle("capturing", capture !== "none");
    panel.setAttribute("aria-hidden", String(capture !== "none"));
    const pill = this.#q("[data-pill]");
    pill.hidden = capture !== "recording";
    this.#q("[data-pill-text]").textContent = fill(this.strings.recording, { seconds, max: this.#maxSeconds });
    this.#q("[data-pill-hint]").textContent = this.strings.recordingHint;
  }

  #onLeave = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    // Older browsers show their prompt only when returnValue is set.
    e.returnValue = "";
  };

  async #screenshot() {
    this.#setCapture("screenshot");
    try {
      this.#addFiles([await captureScreenshot()]);
    } catch (error) {
      if (!isCancel(error)) this.#showError("[data-attach-error]", this.strings.screenshotFailed);
    } finally {
      this.#setCapture("none");
    }
  }

  async #record() {
    this.#setCapture("recording");
    try {
      this.#recording = await startScreenRecording((s) => this.#setCapture("recording", s), {
        maxSeconds: this.#maxSeconds,
        maxBytes: this.limits.maxVideoBytes,
      });
      this.#addFiles([await this.#recording.result]);
    } catch (error) {
      if (!isCancel(error)) this.#showError("[data-attach-error]", this.strings.recordingFailed);
    } finally {
      this.#recording = null;
      this.#setCapture("none");
    }
  }

  #onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !this.isOpen) return;
    // While capturing (the share prompt included), Escape ends the recording, never the report.
    if (this.#capture !== "none") {
      this.#recording?.stop();
      return;
    }
    this.close();
  };

  #onOpenEvent = () => this.open();

  #showForm() {
    this.#q("[data-form]").hidden = false;
    this.#q("[data-sent]").hidden = true;
  }

  #failure(status: number, problem: string | null): string {
    const s = this.strings;
    if (status === 429) return s.rateLimited;
    if (status === 413) return s.tooLarge;
    if (status === 400) return problem ?? s.invalid;
    return s.failed;
  }

  /** The report with a fresh human-check token, when the app gave a `challenge`. */
  async #withToken(report: Report): Promise<Report> {
    if (!this.challenge) return report;
    try {
      const token = await this.challenge();
      return token ? { ...report, challengeToken: token } : report;
    } catch {
      return report; // the server refuses it, in its own words
    }
  }

  async #submit() {
    const messageInput = this.#q<HTMLTextAreaElement>("[data-message]");
    const message = messageInput.value.trim();
    if (!message || this.#sending) return;
    this.#sending = true;
    this.#updateSubmit();
    this.#showError("[data-error]", null);

    const email = this.#q<HTMLInputElement>("[data-email]").value.trim();
    const category = this.#root.querySelector<HTMLInputElement>("input[name=category]:checked")?.value ?? "other";
    const trap = this.#q<HTMLInputElement>("[data-website]").value;
    const report: Report = {
      category,
      message,
      ...(email ? { contactEmail: email } : {}),
      page: this.getAttribute("page") ?? globalThis.location?.pathname ?? "/",
      ...(trap.trim() ? { website: trap } : {}),
    };
    const endpoint = this.getAttribute("endpoint") ?? "/api/feedback";
    let result = await sendReport(endpoint, await this.#withToken(report), this.#files, this.fetcher, this.requestInit);
    // Too busy for files (they can carry megabytes): the words still matter, so send them alone.
    let filesDropped = false;
    if (result.status === 429 && this.#files.length > 0) {
      result = await sendReport(endpoint, await this.#withToken(report), [], this.fetcher, this.requestInit);
      filesDropped = result.ok;
    }
    this.#sending = false;

    if (result.ok) {
      messageInput.value = "";
      this.#q<HTMLInputElement>("[data-email]").value = "";
      this.#q<HTMLInputElement>("[data-website]").value = "";
      this.#setFiles([]);
      this.#showError("[data-attach-error]", null);
      this.#q("[data-thanks]").textContent = filesDropped ? `${this.strings.thanks} ${this.strings.filesDropped}` : this.strings.thanks;
      this.#q("[data-form]").hidden = true;
      this.#q("[data-sent]").hidden = false;
      this.#q<HTMLButtonElement>("[data-close-sent]").focus();
      this.dispatchEvent(new CustomEvent(SENT_EVENT, { detail: { id: result.id }, bubbles: true, composed: true }));
    } else {
      this.#showError("[data-error]", this.#failure(result.status, result.problem));
    }
    this.#updateSubmit();
  }
}

/** Registers the element (once) under `tagName`. */
export function defineEarful(tagName = "earful-feedback"): void {
  if (typeof customElements !== "undefined" && !customElements.get(tagName)) {
    customElements.define(tagName, class extends EarfulElement {});
  }
}
