import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

// Next.js renders client components on the server too, where there is no DOM. Alongside
// ssr.server.test.tsx: the modal attribute survives the server render, and nothing reached for a
// browser global while the module loaded.
describe("<Earful modal> on the server", () => {
  it("renders the inert tag, modal attribute included, without touching browser globals", async () => {
    expect(typeof HTMLElement).toBe("undefined");
    const { Earful } = await import("../src/index.js");
    const html = renderToString(<Earful endpoint="/api/feedback" modal />);
    expect(html).toContain('<earful-feedback endpoint="/api/feedback" modal=""');
  });
});
