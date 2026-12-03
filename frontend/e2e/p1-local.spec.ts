import { expect, test, type Page } from "@playwright/test";

/**
 * P1 gate walk (task 26) against a Local_Mode production build with the P1
 * frontend flags on.
 *
 * Run from `frontend/` with:
 *   $env:VITE_MODERATION_ENABLED="true"; $env:VITE_STATUS_ENABLED="true"; $env:VITE_GAME_ENABLED="true"
 *   npm run test:e2e -- e2e/p1-local.spec.ts
 * and no `VITE_API_BASE_URL`, so the build uses Local_Mode. The Playwright
 * config always rebuilds (`npm run build`) before `vite preview`, and the web
 * server inherits this shell's environment, so the flags reach the build.
 *
 * The spec skips itself when the flags are not set, so a flags-off run of the
 * whole e2e folder does not report false failures.
 *
 * The Local_Mode session lives in memory, so after entry the walk uses in-app
 * navigation (terminal commands and links) until the final `/moderation` load.
 */

const FLAGS = ["VITE_MODERATION_ENABLED", "VITE_STATUS_ENABLED", "VITE_GAME_ENABLED"] as const;
const flagsOn = FLAGS.every((name) => process.env[name] === "true");

const HANDLE = "P1_Walker";
const REASON = "Checkpoint walk report: please review this sample post.";
const COUNT_PATTERN = /^(UNAVAILABLE|[1-9][0-9]*)$/;

async function runCommand(page: Page, text: string): Promise<void> {
  const input = page.locator("#command-input");
  await input.fill(text);
  await input.press("Enter");
}

test.skip(!flagsOn, `set ${FLAGS.join(", ")} to "true" to run the P1 Local_Mode walk`);

test("P1 features in Local_Mode", async ({ page }) => {
  await test.step("01 open / and enter as a guest", async () => {
    await page.goto("/");
    await expect(page.getByTestId("local-mode-badge")).toHaveText("LOCAL MODE");
    await page.getByRole("button", { name: "Enter BBS" }).click();
    await page.getByLabel("Handle", { exact: true }).fill(HANDLE);
    await page.getByRole("button", { name: "Enter as guest" }).click();
    await expect(page).toHaveURL(/\/boards$/);
    await expect(page.getByTestId("session-identity")).toContainText(`${HANDLE} [guest]`);
  });

  await test.step("02 STATUS shows LOCAL MODE - SAMPLE DATA and no count shown as 0", async () => {
    await runCommand(page, "STATUS");
    await expect(page).toHaveURL(/\/status$/);
    await expect(page.getByRole("heading", { level: 1, name: "System Status" })).toBeVisible();
    await expect(page.getByTestId("status-local")).toHaveText("LOCAL MODE - SAMPLE DATA");
    await expect(page.getByTestId("status-backend")).toHaveText("LOCAL MODE - SAMPLE DATA");
    await expect(page.getByTestId("status-session")).toHaveText(HANDLE);
    await expect(page.getByTestId("status-boards")).toHaveText("5");
    for (const id of ["status-boards", "status-threads", "status-messages"]) {
      await expect(page.getByTestId(id)).toHaveText(COUNT_PATTERN);
    }
    await expect(page.getByTestId("status-ai")).toHaveText("FALLBACK");
  });

  await test.step("03 GAME starts CODEBREAKER with 10 attempts", async () => {
    await runCommand(page, "GAME");
    await expect(page).toHaveURL(/\/game$/);
    await expect(page.getByRole("heading", { level: 1, name: "NIGHTLINE CODEBREAKER" })).toBeVisible();
    await expect(page.getByTestId("attempts-remaining")).toHaveText("Attempts remaining: 10 of 10");
  });

  await test.step("04 an invalid guess shows an error and keeps the attempts", async () => {
    await page.getByLabel("Guess", { exact: true }).fill("12a");
    await page.getByRole("button", { name: "Submit guess" }).click();
    await expect(page.getByTestId("guess-error")).toHaveText("Enter exactly four digits 0-9. No guess was used.");
    await expect(page.getByLabel("Guess", { exact: true })).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("attempts-remaining")).toHaveText("Attempts remaining: 10 of 10");
  });

  await test.step("05 a valid guess shows a hint and uses one attempt", async () => {
    await page.getByLabel("Guess", { exact: true }).fill("1234");
    await page.getByRole("button", { name: "Submit guess" }).click();
    await expect(page.getByTestId("guess-history")).toContainText(
      /Guess 1: 1234 - [0-4] in the right place, [0-4] elsewhere/,
    );
    await expect(page.getByTestId("game-announcement")).toContainText(/Guess 1: 1234\. [0-4] in the right place/);
    await expect(page.getByTestId("attempts-remaining")).toHaveText("Attempts remaining: 9 of 10");
  });

  await test.step("06 restart clears the history and attempts", async () => {
    await page.getByRole("button", { name: "Restart game" }).click();
    await expect(page.getByTestId("attempts-remaining")).toHaveText("Attempts remaining: 10 of 10");
    await expect(page.getByTestId("guess-history")).toHaveCount(0);
    await expect(page.getByText("No guesses yet.")).toBeVisible();
    await expect(page.getByTestId("game-announcement")).toHaveText("New game started. History cleared.");
  });

  await test.step("07 report a post: reason, confirmation with Open status, post unchanged", async () => {
    await runCommand(page, "READ TECH_TALK");
    await expect(page).toHaveURL(/\/boards\/TECH_TALK$/);
    await page.getByTestId("board-post").first().getByRole("link").click();
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]{36}$/);
    const root = page.getByTestId("thread-root");
    const before = await root.textContent();
    await root.getByRole("button", { name: /^Report post by / }).click();
    const form = page.getByTestId("report-form");
    await expect(form).toBeVisible();
    await form.getByLabel("Reason for report").fill(REASON);
    await form.getByRole("button", { name: "Submit report" }).click();
    const success = page.getByTestId("report-success");
    await expect(success).toBeVisible();
    await expect(success.locator('[data-badge="status-open"]')).toHaveText("Open");
    await expect(success.locator('[data-badge="user-report"]')).toHaveText("User report");
    await expect(success).toContainText("Report received. A moderator will review it; the post is unchanged.");
    await expect(page.getByTestId("report-id")).toHaveText(/^[0-9a-f-]{36}$/);
    await success.getByRole("button", { name: "Close report" }).click();
    await expect(root).toHaveText(before ?? "");
  });

  await test.step("08 /moderation says a moderator session is required", async () => {
    await page.goto("/moderation");
    await expect(page.getByRole("heading", { level: 1, name: "Moderation queue" })).toBeVisible();
    await expect(page.getByTestId("moderation-forbidden")).toContainText(
      "A moderator session is required to view the report queue.",
    );
    await expect(page.getByTestId("moderation-local-note")).toBeVisible();
    await expect(page.getByTestId("report-item")).toHaveCount(0);
  });
});
