import { defineConfig } from "@playwright/test";

/**
 * Live smoke walk against a deployed NIGHTLINE (no local web server).
 *
 * Run from `frontend/` with:
 *   $env:NIGHTLINE_LIVE_URL="https://main.d27nhzl56ov4vd.amplifyapp.com"
 *   npx playwright test -c playwright.live.config.ts
 *
 * The spec skips itself when NIGHTLINE_LIVE_URL is not set. The walk writes
 * one root post and one reply marked "Smoke test" to the live deployment.
 */
const liveUrl = process.env.NIGHTLINE_LIVE_URL;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "live-smoke.spec.ts",
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  use: liveUrl ? { baseURL: liveUrl } : {},
});
