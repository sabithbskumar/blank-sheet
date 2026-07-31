import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  reporter: [["list"]],
  // Several suites bundle many scenarios into one test via test.step() (see
  // each spec's own comment for why), and exercise PDF export or a
  // 198-page stress-test fixture — comfortably past the 30s default.
  timeout: 120_000,
  use: {
    baseURL: "http://localhost:5173",
    viewport: { width: 1280, height: 1400 },
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "pnpm dev",
    url: "http://localhost:5173",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
