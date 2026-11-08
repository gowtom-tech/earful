import { expect, type Page, test } from "@playwright/test";

/** A valid 16x16 red PNG (libpng decodes it; the server's sanitizer leaves it byte for byte). */
const PNG_16x16_RED = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mP4z8BAEmIY1TCqYfhqAACQ+f8B8u7oVwAAAABJRU5ErkJggg==",
  "base64",
);

async function reports(page: Page) {
  const res = await page.request.get("/api/reports");
  return (await res.json()) as {
    id: string;
    category: string;
    message: string;
    contactEmail: string | null;
    page: string;
    files: { key: string; contentType: string }[];
  }[];
}

test("a visitor sends a report with a picture", async ({ page }, info) => {
  await page.goto("/");
  const tab = page.getByRole("button", { name: "Feedback" });
  await expect(tab).toBeVisible();
  await page.screenshot({ path: info.outputPath("1-tab.png") });

  await tab.click();
  const dialog = page.getByRole("dialog", { name: "Send us feedback" });
  await expect(dialog).toBeVisible();
  await dialog.getByText("An idea").click();
  await dialog.getByLabel("What happened?").fill("The pricing table is hard to read on my phone");
  await dialog.locator("input[type=file]").setInputFiles({ name: "my-holiday.png", mimeType: "image/png", buffer: PNG_16x16_RED });
  await expect(dialog.getByRole("button", { name: "Remove my-holiday.png" })).toBeVisible();
  await dialog.getByLabel("Your email").fill("visitor@example.com");
  await page.screenshot({ path: info.outputPath("2-form.png") });

  await dialog.getByRole("button", { name: "Send feedback" }).click();
  await expect(dialog.getByText("Thank you.")).toBeVisible();
  await page.screenshot({ path: info.outputPath("3-sent.png") });

  const stored = (await reports(page)).find((r) => r.message.startsWith("The pricing table"));
  expect(stored).toMatchObject({ category: "idea", contactEmail: "visitor@example.com", page: "/" });
  expect(stored?.files).toEqual([{ key: `${stored?.id}/1.png`, contentType: "image/png", size: PNG_16x16_RED.length }]);
});

test("the server's refusal is shown in its words", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Feedback" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("What happened?").fill("bad email");
  await dialog.getByLabel("Your email").fill("not-an-address");
  await dialog.getByRole("button", { name: "Send feedback" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That doesn't look like an email address.");
});

test("a button elsewhere on the page opens it, and Escape closes it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open it from a button" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page.getByRole("button", { name: "Feedback" })).toBeVisible();
});

test("desktop: takes a screenshot of the tab", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "phones have no screen capture; the buttons are hidden there");
  await page.goto("/");
  await page.getByRole("button", { name: "Feedback" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Screenshot" }).click();
  await expect(dialog.getByRole("button", { name: "Remove Screenshot" })).toBeVisible({ timeout: 10_000 });
  await dialog.getByLabel("What happened?").fill("captured");
  await dialog.getByRole("button", { name: "Send feedback" }).click();
  await expect(dialog.getByText("Thank you.")).toBeVisible();
  const stored = (await reports(page)).find((r) => r.message === "captured");
  expect(stored?.files[0]?.contentType).toBe("image/png");
});

test("desktop: records a few seconds of the tab", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "phones have no screen capture; the buttons are hidden there");
  await page.goto("/");
  await page.getByRole("button", { name: "Feedback" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Record/ }).click();
  const pill = page.getByRole("status");
  await expect(pill).toContainText("Recording", { timeout: 10_000 });
  await expect(pill).toContainText("Recording 2s");
  await page.screenshot({ path: info.outputPath("4-recording.png") });
  await pill.getByRole("button", { name: "Stop" }).click();
  await expect(dialog.getByRole("button", { name: "Remove Recording" })).toBeVisible({ timeout: 10_000 });
  await dialog.getByLabel("What happened?").fill("recorded");
  await dialog.getByRole("button", { name: "Send feedback" }).click();
  await expect(dialog.getByText("Thank you.")).toBeVisible();
  const stored = (await reports(page)).find((r) => r.message === "recorded");
  expect(stored?.files[0]?.contentType).toBe("video/webm");
});

test("phone: no capture buttons, the form fits the screen", async ({ page }, info) => {
  test.skip(info.project.name !== "phone", "phone layout only");
  // Phone browsers have no getDisplayMedia; desktop Chromium emulating a phone still does.
  await page.addInitScript(() => {
    Object.defineProperty(MediaDevices.prototype, "getDisplayMedia", { value: undefined });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Feedback" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Screenshot" })).toBeHidden();
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize();
  expect(box && viewport && box.x >= 0 && box.x + box.width <= viewport.width).toBe(true);
  await page.screenshot({ path: info.outputPath("phone-form.png") });
});

test("desktop: a modal form steps aside, backdrop and all, while taking the screenshot", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "phones have no screen capture; the buttons are hidden there");
  await page.goto("/");
  await page.evaluate(() => document.querySelector("earful-feedback")?.setAttribute("modal", ""));
  await page.getByRole("button", { name: "Feedback" }).click();
  const dialog = page.getByRole("dialog");
  await page.screenshot({ path: info.outputPath("5-modal.png") });
  await dialog.getByRole("button", { name: "Screenshot" }).click();
  await expect(dialog.getByRole("button", { name: "Remove Screenshot" })).toBeVisible({ timeout: 10_000 });
  // The captured page's corner is the page's own white, not the backdrop's dimmed grey.
  const corner = await page.evaluate(async () => {
    const img = document.querySelector("earful-feedback")?.shadowRoot?.querySelector<HTMLImageElement>(".previews img");
    if (!img) return [];
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const context = canvas.getContext("2d");
    context?.drawImage(img, 0, 0);
    return Array.from(context?.getImageData(4, 4, 1, 1).data.slice(0, 3) ?? []);
  });
  expect(corner).toHaveLength(3);
  expect(Math.min(...corner)).toBeGreaterThan(200);
  // A click beside the form closes it.
  await page.mouse.click(5, 5);
  await expect(dialog).toBeHidden();
});
