import { defineConfig } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Cancelling a paid invoice (refund, credit, re-issue), credit-note refunds, walk-in customers and the refund voucher,
// in the browser, on a fresh garage database of their own.
const dataDir = mkdtempSync(join(tmpdir(), "ffgp-e2e-refund-"));

export default defineConfig({
  testDir: "apps/desktop/test",
  testMatch: "refund.spec.ts",
  outputDir: "test-results",
  // One long walk through every path, on a loaded machine.
  timeout: 360_000,
  expect: { timeout: 15_000 },
  workers: 1,
  use: { baseURL: "http://localhost:5180", viewport: { width: 1440, height: 900 }, colorScheme: "light" },
  webServer: [
    { command: "npm run dev:server -w @ffgp/server", url: "http://127.0.0.1:4780/api/health", env: { FFGP_DATA: dataDir, PORT: "4780" }, reuseExistingServer: false, timeout: 180_000 },
    { command: "npm run web -w @ffgp/desktop", url: "http://localhost:5180", reuseExistingServer: false, timeout: 180_000 },
  ],
});
