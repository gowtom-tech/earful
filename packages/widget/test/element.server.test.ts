import { describe, expect, it } from "vitest";

describe("@earful-dev/widget on the server", () => {
  it("can be imported where there is no DOM, and defining the element is a no-op there", async () => {
    expect(typeof globalThis.HTMLElement).toBe("undefined");
    const widget = await import("../src/index.js");
    expect(() => widget.defineEarful()).not.toThrow();
  });
});
