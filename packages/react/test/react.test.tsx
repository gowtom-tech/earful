import { attachmentProblem, DEFAULT_LIMITS, type EarfulElement } from "@earful-dev/widget";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAPTURE_EVENT, CLOSE_EVENT, Earful, openFeedback } from "../src/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => document.body.replaceChildren());

async function render(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return host.querySelector("earful-feedback") as EarfulElement;
}

describe("<Earful>", () => {
  it("renders the element with its attributes and properties", async () => {
    const el = await render(
      <Earful endpoint="/api/feedback" page="/x" disableCapture strings={{ tab: "Tell us" }} requestInit={{ headers: { a: "b" } }} />,
    );
    expect(el.getAttribute("endpoint")).toBe("/api/feedback");
    expect(el.getAttribute("capture")).toBe("off");
    expect(el.strings.tab).toBe("Tell us");
    expect(el.strings.heading).toBe("Send us feedback");
    expect(el.requestInit).toEqual({ headers: { a: "b" } });
    expect(customElements.get("earful-feedback")).toBeDefined();
  });

  it("passes a fetcher to the element, for hosts that send through their own client", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: "abc" }), { status: 202 }));
    const el = await render(<Earful endpoint="/api/feedback" fetcher={fetcher as unknown as typeof fetch} />);
    await el.fetcher("/api/feedback", { method: "POST" });
    expect(fetcher).toHaveBeenCalledWith("/api/feedback", { method: "POST" });
  });

  it("passes upload limits to the element over the defaults, e.g. under a proxy's 4.5 MB body cap", async () => {
    const el = await render(<Earful endpoint="/api/feedback" limits={{ maxTotalFileBytes: 4_000_000, maxVideoBytes: 3_500_000 }} />);
    expect(el.limits.maxTotalFileBytes).toBe(4_000_000);
    expect(el.limits.maxVideoBytes).toBe(3_500_000);
    expect(el.limits.maxFiles).toBe(DEFAULT_LIMITS.maxFiles);
    const big = new File([new Uint8Array(3_000_000)], "a.png", { type: "image/png" });
    expect(attachmentProblem([big, big], el.limits)).not.toBeNull();
    expect(attachmentProblem([big, big], DEFAULT_LIMITS)).toBeNull();
    document.body.replaceChildren();
    expect((await render(<Earful endpoint="/api/feedback" />)).limits).toEqual(DEFAULT_LIMITS);
  });

  it("is modal only when asked", async () => {
    expect((await render(<Earful endpoint="/api/feedback" />)).hasAttribute("modal")).toBe(false);
    document.body.replaceChildren();
    expect((await render(<Earful endpoint="/api/feedback" modal />)).hasAttribute("modal")).toBe(true);
  });

  it("calls onCaptureChange when a capture starts and ends", async () => {
    const onCaptureChange = vi.fn();
    const el = await render(<Earful endpoint="/api/feedback" onCaptureChange={onCaptureChange} />);
    el.dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail: { capture: "recording" } }));
    el.dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail: { capture: "none" } }));
    expect(onCaptureChange.mock.calls).toEqual([["recording"], ["none"]]);
  });

  it("calls onSent with the id", async () => {
    const onSent = vi.fn();
    const el = await render(<Earful endpoint="/api/feedback" onSent={onSent} />);
    el.dispatchEvent(new CustomEvent("earful:sent", { detail: { id: "abc" } }));
    expect(onSent).toHaveBeenCalledWith("abc");
  });

  it("calls onClose when the form closes", async () => {
    const onClose = vi.fn();
    const el = await render(<Earful endpoint="/api/feedback" onClose={onClose} />);
    el.dispatchEvent(new CustomEvent(CLOSE_EVENT));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens through openFeedback()", async () => {
    const el = await render(<Earful endpoint="/api/feedback" />);
    openFeedback();
    expect(el.isOpen).toBe(true);
  });
});
