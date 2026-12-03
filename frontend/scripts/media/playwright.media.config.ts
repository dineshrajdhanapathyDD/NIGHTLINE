import { defineConfig } from "@playwright/test";

/**
 * Demo media recording against the deployed NIGHTLINE (no local web server).
 *
 * Run from `frontend/` after `scripts/media/synthesize.ps1` has written
 * `scripts/media/out/durations.json`:
 *   $env:NIGHTLINE_LIVE_URL="https://main.d27nhzl56ov4vd.amplifyapp.com"
 *   npx playwright test -c scripts/media/playwright.media.config.ts
 *
 * The recording writes one root post and one reply marked "Demo post" /
 * "Demo reply" to TECH_TALK. Video and traces go to scripts/media/out/
 * (gitignored); screenshots go to docs/media/.
 */
const liveUrl = process.env.NIGHTLINE_LIVE_URL;
const size = { width: 1280, height: 800 };

export default defineConfig({
  testDir: ".",
  testMatch: "record.spec.ts",
  outputDir: "./out/test-results",
  retries: 0,
  workers: 1,
  timeout: 600_000,
  expect: { timeout: 30_000 },
  reporter: [["list"]],
  use: {
    ...(liveUrl ? { baseURL: liveUrl } : {}),
    browserName: "chromium",
    viewport: size,
    video: { mode: "on", size },
    colorScheme: "dark",
  },
});
