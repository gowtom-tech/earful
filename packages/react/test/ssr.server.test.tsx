import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Earful } from "../src/index.js";

/** Next.js renders client components on the server first, where there is no DOM. */
describe("<Earful> on the server", () => {
  it("renders the inert tag without touching the DOM", () => {
    const html = renderToString(<Earful endpoint="/api/feedback" page="/x" />);
    expect(html).toContain('<earful-feedback endpoint="/api/feedback" page="/x">');
  });
});
