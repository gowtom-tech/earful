import type { FeedbackRelayElement } from "@feedback-relay/widget";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedbackRelay, openFeedback } from "../src/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => document.body.replaceChildren());

async function render(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return host.querySelector("feedback-relay") as FeedbackRelayElement;
}

describe("<FeedbackRelay>", () => {
  it("renders the element with its attributes and properties", async () => {
    const el = await render(
      <FeedbackRelay
        endpoint="/api/feedback"
        page="/x"
        disableCapture
        strings={{ tab: "Tell us" }}
        requestInit={{ headers: { a: "b" } }}
      />,
    );
    expect(el.getAttribute("endpoint")).toBe("/api/feedback");
    expect(el.getAttribute("capture")).toBe("off");
    expect(el.strings.tab).toBe("Tell us");
    expect(el.strings.heading).toBe("Send us feedback");
    expect(el.requestInit).toEqual({ headers: { a: "b" } });
    expect(customElements.get("feedback-relay")).toBeDefined();
  });

  it("calls onSent with the id", async () => {
    const onSent = vi.fn();
    const el = await render(<FeedbackRelay endpoint="/api/feedback" onSent={onSent} />);
    el.dispatchEvent(new CustomEvent("feedback-relay:sent", { detail: { id: "abc" } }));
    expect(onSent).toHaveBeenCalledWith("abc");
  });

  it("opens through openFeedback()", async () => {
    const el = await render(<FeedbackRelay endpoint="/api/feedback" />);
    openFeedback();
    expect(el.isOpen).toBe(true);
  });
});
