import { defineConfig } from "@playwright/test"

const url = "http://localhost:4173/sumak/"

export default defineConfig({
  testDir: "test",
  timeout: 90_000,
  expect: { timeout: 30_000 },
  forbidOnly: true,
  reporter: "list",
  use: { baseURL: url, browserName: "chromium", trace: "retain-on-failure" },
  webServer: { command: "vitepress preview --port 4173", url },
})
