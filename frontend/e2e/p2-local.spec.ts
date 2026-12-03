import { expect, test } from "@playwright/test";

/**
 * P2 file library walk (task 29) against a Local_Mode production build.
 *
 * Run from `frontend/` with:
 *   $env:VITE_FILE_LIBRARY_ENABLED="true"
 *   npm run test:e2e -- e2e/p2-local.spec.ts
 * The Playwright config rebuilds before `vite preview`, and with the flag on
 * `vite build` copies the checked library files to `dist/library`.
 *
 * The spec skips itself unless the flag is `true`.
 */

const flagOn = process.env.VITE_FILE_LIBRARY_ENABLED === "true";

test.skip(!flagOn, 'set VITE_FILE_LIBRARY_ENABLED to "true" to run the P2 file library walk');

test("P2 file library in Local_Mode", async ({ page }) => {
  await page.goto("/library");
  await expect(page.getByRole("heading", { level: 1, name: "FILE AREA" })).toBeVisible();

  const available = page.getByTestId("library-available");
  await expect(available.first()).toHaveText("AVAILABLE");

  const entry = page.locator("li", { has: available }).first();
  const link = entry.getByRole("link", { name: /^Download / });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", /^\/library\/[a-z0-9-]+\.txt$/);
  await expect(link).toHaveAttribute("download", /^[a-z0-9]+(?:[-_.][a-z0-9]+)*\.txt$/);
});
