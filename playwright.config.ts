import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4176";
export default defineConfig({
  testDir: "e2e",
  workers: 1,
  use: {
    baseURL,
    isMobile: true,
    hasTouch: true,
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        viewport: { width: 412, height: 915 },
        launchOptions: process.env.CI
          ? { channel: "chrome" }
          : { executablePath: process.env.CHROMIUM_PATH },
      },
    },
    {
      name: "webkit",
      use: { browserName: "webkit", viewport: { width: 390, height: 844 } },
    },
  ],
  webServer: {
    command: "node scripts/dev.mjs",
    env: { PHOTO_E2E: "1" },
    url: baseURL,
    reuseExistingServer: false,
  },
});
