import { defineConfig, devices } from "@playwright/test";

/** Browser tests of the widget against examples/node-server (run `pnpm build` first). */
export default defineConfig({
  testDir: "e2e",
  outputDir: "e2e/.results",
  use: { baseURL: "http://127.0.0.1:5288", trace: "retain-on-failure" },
  webServer: {
    command: "node examples/node-server/server.mjs",
    url: "http://127.0.0.1:5288",
    reuseExistingServer: false,
    env: { PORT: "5288" },
  },
  projects: [
    {
      name: "desktop",
      use: {
        ...devices["Desktop Chrome"],
        // Full Chromium in new headless mode: the headless shell cannot capture a tab.
        channel: "chromium",
        launchOptions: { args: ["--auto-accept-this-tab-capture"] },
      },
    },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
});
