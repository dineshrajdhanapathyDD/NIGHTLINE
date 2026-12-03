import { expect, test, type Page } from "@playwright/test";

/**
 * P0 gate walk (task 19) against a Local_Mode production build.
 *
 * Run with `npm run test:e2e -- e2e/p0-local.spec.ts` and no `VITE_API_BASE_URL`
 * set, so the build uses Local_Mode. The Playwright config builds the app and
 * serves it with `vite preview` on port 4173, then stops the server.
 *
 * The Local_Mode session lives in memory, so after entry the walk only uses
 * in-app navigation (links and terminal commands), never a full page load.
 */

const HANDLE = "P0_Walker";
const ROOT_TITLE = "P0 gate walk root post";
const ROOT_CONTENT = "Root post written by the P0 Local_Mode walk.";
const REPLY_CONTENT = "Reply written by the P0 Local_Mode walk.";

async function runCommand(page: Page, text: string): Promise<void> {
  const input = page.locator("#command-input");
  await input.fill(text);
  await input.press("Enter");
}

test("P0 path in Local_Mode", async ({ page }) => {
  await test.step("01 open / and see the connection screen with BBS ONLINE and local status", async () => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "NIGHTLINE BBS" })).toBeVisible();
    await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "online");
    await expect(page.getByTestId("connection-status")).toContainText("BBS ONLINE");
    await expect(page.getByTestId("local-mode-badge")).toHaveText("LOCAL MODE");
  });

  await test.step("02 Enter BBS", async () => {
    await page.getByRole("button", { name: "Enter BBS" }).click();
    await expect(page).toHaveURL(/\/enter$/);
    await expect(page.getByRole("heading", { level: 1, name: "Enter NIGHTLINE" })).toBeVisible();
  });

  await test.step("03 enter as a guest with a valid handle", async () => {
    await page.getByLabel("Handle", { exact: true }).fill(HANDLE);
    await page.getByRole("button", { name: "Enter as guest" }).click();
    await expect(page).toHaveURL(/\/boards$/);
    await expect(page.getByTestId("session-identity")).toContainText(`${HANDLE} [guest]`);
  });

  await test.step("04 open TECH_TALK", async () => {
    await page.getByRole("link", { name: "Tech Talk", exact: true }).click();
    await expect(page).toHaveURL(/\/boards\/TECH_TALK$/);
    await expect(page.getByRole("heading", { level: 1, name: "Tech Talk" })).toBeVisible();
    expect(await page.getByTestId("board-post").count()).toBeGreaterThan(0);
  });

  await test.step("05 open a discussion", async () => {
    const first = page.getByTestId("board-post").first().getByRole("link");
    const title = (await first.textContent()) ?? "";
    await first.click();
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(page.getByTestId("thread-root")).toBeVisible();
  });

  await test.step("06 publish a new root post", async () => {
    await page.getByRole("link", { name: "Back to board" }).click();
    await page.getByRole("link", { name: "Start a new discussion" }).click();
    await expect(page).toHaveURL(/\/compose\/TECH_TALK$/);
    await page.getByLabel("Title", { exact: true }).fill(ROOT_TITLE);
    await page.locator('textarea[name="content"]').fill(ROOT_CONTENT);
    await page.getByRole("button", { name: "Post message" }).click();
    await expect(page.getByTestId("composer-success")).toContainText("Message posted.");
    await page.getByRole("link", { name: "Open your new thread" }).click();
    await expect(page.getByRole("heading", { level: 1, name: ROOT_TITLE })).toBeVisible();
    await expect(page.getByTestId("thread-root")).toContainText(ROOT_CONTENT);
    await expect(page.getByTestId("thread-root")).toContainText(HANDLE);
  });

  await test.step("07 publish a reply", async () => {
    await page.getByRole("link", { name: "Reply to this thread" }).click();
    await expect(page.getByTestId("reply-context")).toContainText(ROOT_TITLE);
    await page.locator('textarea[name="content"]').fill(REPLY_CONTENT);
    await page.getByRole("button", { name: "Post reply" }).click();
    await expect(page.getByTestId("composer-success")).toContainText("Reply posted.");
    await page.getByRole("link", { name: "View your reply in the thread" }).click();
    await expect(page.getByTestId("thread-reply")).toContainText(REPLY_CONTENT);
  });

  await test.step("08 ask the Sysop and see FALLBACK, LOCAL MODE - SAMPLE DATA, and citations", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Sysop" }).click();
    await expect(page).toHaveURL(/\/sysop$/);
    await page.locator('textarea[name="question"]').fill("What is everyone discussing today?");
    await page.getByRole("button", { name: "Ask the Sysop" }).click();
    await expect(page.getByTestId("sysop-response")).toBeVisible();
    await expect(page.getByTestId("sysop-mode")).toContainText("FALLBACK");
    await expect(page.getByTestId("sysop-local")).toHaveText("LOCAL MODE - SAMPLE DATA");
    const citations = page.getByRole("list", { name: "Cited discussions" }).getByRole("link");
    expect(await citations.count()).toBeGreaterThan(0);
  });

  await test.step("09 a citation link opens a real thread", async () => {
    const citation = page
      .getByRole("list", { name: "Cited discussions" })
      .locator('a[href^="/threads/"]')
      .first();
    await citation.click();
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]{36}(#post-[0-9a-f-]{36})?$/);
    await expect(page.getByTestId("thread-root")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Thread");
  });

  await test.step("10 terminal command BOARDS", async () => {
    await runCommand(page, "BOARDS");
    await expect(page).toHaveURL(/\/boards$/);
    await expect(page.getByRole("heading", { level: 1, name: "Boards" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Tech Talk", exact: true })).toBeVisible();
  });

  await test.step("11 terminal command READ TECH_TALK", async () => {
    await runCommand(page, "READ TECH_TALK");
    await expect(page).toHaveURL(/\/boards\/TECH_TALK$/);
    await expect(page.getByRole("heading", { level: 1, name: "Tech Talk" })).toBeVisible();
    await expect(page.getByTestId("board-post").filter({ hasText: ROOT_TITLE })).toHaveCount(1);
  });

  await test.step("12 terminal command SEARCH serverless", async () => {
    await runCommand(page, "SEARCH serverless");
    await expect(page).toHaveURL(/\/search\?q=serverless$/);
    await expect(page.getByTestId("search-result").first()).toBeVisible();
    await expect(page.getByTestId("search-result").first()).toContainText(/serverless/i);
  });
});
