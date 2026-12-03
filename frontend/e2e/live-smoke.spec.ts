import { expect, test } from "@playwright/test";

/**
 * Live smoke walk against a deployed NIGHTLINE (HTTP API through the Amplify
 * same-origin `/api/*` proxy, not Local_Mode).
 *
 * Run from `frontend/` with the separate config, which starts no web server:
 *   $env:NIGHTLINE_LIVE_URL="https://main.d27nhzl56ov4vd.amplifyapp.com"
 *   npx playwright test -c playwright.live.config.ts
 *
 * The spec skips itself unless NIGHTLINE_LIVE_URL is set. It writes one root
 * post and one reply to TECH_TALK, both marked "Smoke test <timestamp>".
 * Observed values (Sysop mode, availability, status values) are attached as
 * test annotations and printed with a `[live-smoke]` prefix.
 */

const liveUrl = process.env.NIGHTLINE_LIVE_URL;
test.skip(!liveUrl, "set NIGHTLINE_LIVE_URL to run the live smoke walk");
if (liveUrl) test.use({ baseURL: liveUrl });

const STAMP = new Date().toISOString();
const HANDLE = `smoke_${Date.now().toString(36)}`.slice(0, 20);
const ROOT_TITLE = `Smoke test ${STAMP}`;
const ROOT_CONTENT = `Smoke test root post written by the live Playwright walk at ${STAMP}. Safe to ignore.`;
const REPLY_CONTENT = `Smoke test reply written by the live Playwright walk at ${STAMP}. Safe to ignore.`;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function record(type: string, description: string): void {
  test.info().annotations.push({ type, description });
  console.log(`[live-smoke] ${type}: ${description}`);
}

test("live smoke walk", async ({ page }) => {
  let threadPath = "";

  await test.step("01 connection screen shows BBS ONLINE and no LOCAL MODE badge", async () => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "NIGHTLINE BBS" })).toBeVisible();
    await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "online");
    await expect(page.getByTestId("connection-status")).toContainText("BBS ONLINE");
    await expect(page.getByTestId("local-mode-badge")).toHaveCount(0);
  });

  await test.step("02 Enter BBS", async () => {
    await page.getByRole("button", { name: "Enter BBS" }).click();
    await expect(page).toHaveURL(/\/enter$/);
  });

  await test.step("03 guest entry with a unique handle", async () => {
    await page.getByLabel("Handle", { exact: true }).fill(HANDLE);
    await page.getByRole("button", { name: "Enter as guest" }).click();
    await expect(page).toHaveURL(/\/boards$/);
    await expect(page.getByTestId("session-identity")).toContainText(`${HANDLE} [guest]`);
    record("handle", HANDLE);
  });

  await test.step("04 open TECH_TALK and a thread", async () => {
    await page.getByRole("link", { name: "Tech Talk", exact: true }).click();
    await expect(page).toHaveURL(/\/boards\/TECH_TALK$/);
    await expect(page.getByTestId("board-post").first()).toBeVisible();
    const first = page.getByTestId("board-post").first().getByRole("link");
    const title = (await first.textContent()) ?? "";
    await first.click();
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(page.getByTestId("thread-root")).toBeVisible();
  });

  await test.step("05 publish a root post", async () => {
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
    threadPath = new URL(page.url()).pathname;
    record("thread", threadPath);
  });

  await test.step("06 publish a reply", async () => {
    await page.getByRole("link", { name: "Reply to this thread" }).click();
    await expect(page.getByTestId("reply-context")).toContainText(ROOT_TITLE);
    await page.locator('textarea[name="content"]').fill(REPLY_CONTENT);
    await page.getByRole("button", { name: "Post reply" }).click();
    await expect(page.getByTestId("composer-success")).toContainText("Reply posted.");
    await page.getByRole("link", { name: "View your reply in the thread" }).click();
    await expect(page.getByTestId("thread-reply").filter({ hasText: REPLY_CONTENT })).toHaveCount(1);
  });

  await test.step("07 reload: post and reply persisted server-side", async () => {
    await page.goto(threadPath);
    await expect(page.getByRole("heading", { level: 1, name: ROOT_TITLE })).toBeVisible();
    await expect(page.getByTestId("thread-reply").filter({ hasText: REPLY_CONTENT })).toHaveCount(1);
    await expect(page.getByTestId("session-identity")).toContainText(`${HANDLE} [guest]`);

    // Browser storage must not hold the post; the API must return it.
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    expect(stored).not.toContain(ROOT_TITLE);
    const postId = threadPath.split("/").pop() ?? "";
    const response = await page.request.get(`/api/posts/${postId}`);
    expect(response.status()).toBe(200);
    const body = await response.text();
    expect(body).toContain(ROOT_TITLE);
    expect(body).toContain(REPLY_CONTENT);
    record("persistence", `GET /api/posts/${postId} -> ${response.status()}, contains root title and reply`);
  });

  await test.step("08 ask the Sysop and open a citation", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Sysop" }).click();
    await expect(page).toHaveURL(/\/sysop$/);
    await page.locator('textarea[name="question"]').fill("What is everyone discussing today?");
    await page.getByRole("button", { name: "Ask the Sysop" }).click();
    await expect(page.getByTestId("sysop-response")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("sysop-local")).toHaveCount(0);
    const mode = ((await page.getByTestId("sysop-mode").textContent()) ?? "").trim();
    const availability = ((await page.getByTestId("sysop-availability").textContent()) ?? "").trim();
    const answer = ((await page.getByTestId("sysop-answer").textContent().catch(() => "")) ?? "").trim();
    record("sysop-mode", mode);
    record("sysop-availability", availability);
    record("sysop-answer-words", String(answer.split(/\s+/).filter(Boolean).length));
    expect(mode === "LIVE AI" || mode.startsWith("FALLBACK")).toBe(true);

    const citations = page.getByRole("list", { name: "Cited discussions" }).locator('a[href^="/threads/"]');
    const count = await citations.count();
    record("sysop-citations", String(count));
    expect(count).toBeGreaterThan(0);
    const href = (await citations.first().getAttribute("href")) ?? "";
    record("citation-opened", href);
    await citations.first().click();
    await expect(page).toHaveURL(new RegExp(`/threads/${UUID.source}(#post-${UUID.source})?$`));
    await expect(page.getByTestId("thread-root")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Thread");
  });

  await test.step("09 /status shows AI state and counts", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Status" }).click();
    await expect(page).toHaveURL(/\/status$/);
    await expect(page.getByRole("heading", { level: 1, name: "System Status" })).toBeVisible();
    await expect(page.getByTestId("status-local")).toHaveCount(0);
    const values: string[] = [];
    for (const id of ["status-boards", "status-threads", "status-messages", "status-ai", "status-backend", "status-version"]) {
      await expect(page.getByTestId(id)).not.toHaveText("");
      values.push(`${id}=${((await page.getByTestId(id).textContent()) ?? "").trim()}`);
    }
    record("status", values.join(", "));
    await expect(page.getByTestId("status-boards")).toHaveText("5");
  });

  await test.step("10 /game loads", async () => {
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Game" }).click();
    await expect(page).toHaveURL(/\/game$/);
    await expect(page.getByRole("heading", { level: 1, name: "NIGHTLINE CODEBREAKER" })).toBeVisible();
    await expect(page.getByTestId("attempts-remaining")).toHaveText("Attempts remaining: 10 of 10");
  });

  await test.step("11 /library shows files AVAILABLE", async () => {
    await page.goto("/library");
    await expect(page.getByRole("heading", { level: 1, name: "FILE AREA" })).toBeVisible();
    const available = page.getByTestId("library-available");
    await expect(available.first()).toHaveText("AVAILABLE");
    record("library-available", String(await available.count()));
    await expect(page.getByTestId("library-unavailable")).toHaveCount(0);
  });

  await test.step("12 logout", async () => {
    await page.getByRole("button", { name: "Log out" }).click();
    await expect(page.getByTestId("session-identity")).toHaveCount(0);
    const response = await page.request.get("/api/sessions/current");
    record("after-logout", `GET /api/sessions/current -> ${response.status()}`);
    expect(response.status()).not.toBe(200);
  });
});
