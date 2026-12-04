import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * Records the NIGHTLINE demo walk against the live deployment.
 *
 * Each narration segment (narration.json) starts a timer, performs its UI
 * action, and then waits until at least the segment's Polly clip length
 * (out/durations.json) plus a short gap has passed. The measured start of
 * every segment, relative to the start of the test, goes to out/timeline.json;
 * merge.ps1 places each clip at that offset. Screenshots go to docs/media/.
 *
 * Content written to the live site: one TECH_TALK root post titled
 * "Demo post <UTC time>" and one reply, both saying they are safe to ignore.
 */

const liveUrl = process.env.NIGHTLINE_LIVE_URL;
test.skip(!liveUrl, "set NIGHTLINE_LIVE_URL to record the demo");

interface Segment {
  readonly id: string;
  readonly text: string;
  readonly liveText?: string;
  readonly screenshot?: string;
}
interface TimelineEntry {
  readonly id: string;
  readonly clip: string;
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly audioMs: number;
}

const GAP_MS = 600;
const STAMP = new Date().toISOString();
const HANDLE = `demo_${Date.now().toString(36)}`.slice(0, 20);
const ROOT_TITLE = `Demo post ${STAMP.slice(0, 16).replace("T", " ")} UTC`;
const ROOT_CONTENT = `Demo post written by the NIGHTLINE demo video recording at ${STAMP}. Safe to ignore.`;
const REPLY_CONTENT = `Demo reply written by the NIGHTLINE demo video recording at ${STAMP}. Safe to ignore.`;

const ARCHITECTURE_SLIDE = String.raw`
 Browser: React terminal client
     |  HTTPS
     v
 AWS Amplify Hosting ---- /api/* same-origin proxy ----> Amazon API Gateway (HTTP API)
                                                              |
                                                              v
                     AWS Lambda, Python 3.13: session | community-read | community-write | sysop | maintenance
                              |                                              |
                              v                                              v
                     Amazon DynamoDB                                 Amazon Bedrock (Nova Lite)
                     one table + 2 GSIs                              via Strands Agents
                                                                     + deterministic fallback

 Infrastructure as code: AWS CDK (TypeScript), stacks data | backend | frontend`;

const KIRO_SLIDE = String.raw`
 Specs      .kiro/specs/nightline/   requirements.md  design.md  tasks.md
 Steering   .kiro/steering/          product  architecture  security  coding-standards  ui-design
 Hooks      .kiro/hooks/             tests and typecheck on save, protected-file guard, staged secret scan
 Agents     .kiro/agents/            nightline-specialist (build)  nightline-qa-security-reviewer (review)
 MCP        AWS MCP servers for documentation lookups
 Tests      Hypothesis and fast-check property tests, Vitest, pytest, Playwright
 Evidence   docs/evidence/           what actually ran, and what did not`;

function slideHtml(title: string, body: string): string {
  const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>
  /* Values from src/styles/palette.ts (bg, text, primary, textMuted, textBright, border). */
  body { margin: 0; background: #050907; color: #83c99a; font-family: "JetBrains Mono", "IBM Plex Mono", "Fira Code", ui-monospace, monospace; }
  main { padding: 48px 40px; }
  h1 { color: #39ff78; font-size: 30px; margin: 0 0 8px; text-shadow: 0 0 6px rgba(57, 255, 120, 0.35); }
  p { color: #789782; margin: 0 0 24px; }
  pre { color: #e6f2ea; font-size: 15px; line-height: 1.55; border: 1px solid #3a8f57; padding: 20px; white-space: pre; }
</style></head><body><main><h1>${escape(title)}</h1><p>NIGHTLINE BBS - slide, not the live site</p><pre>${escape(body)}</pre></main></body></html>`;
}

test("record NIGHTLINE demo", async ({ page }) => {
  const mediaDir = test.info().project.testDir;
  const outDir = join(mediaDir, "out");
  const docsDir = resolve(mediaDir, "..", "..", "..", "docs", "media");
  mkdirSync(docsDir, { recursive: true });

  const narration = JSON.parse(readFileSync(join(mediaDir, "narration.json"), "utf8")) as { segments: Segment[] };
  const durations = (JSON.parse(readFileSync(join(outDir, "durations.json"), "utf8")) as { durations: Record<string, number> })
    .durations;
  const segments = new Map(narration.segments.map((s) => [s.id, s]));
  const timeline: TimelineEntry[] = [];
  const observed: Record<string, string | number | boolean | string[]> = { handle: HANDLE, rootTitle: ROOT_TITLE };
  const t0 = Date.now();

  const shot = async (target: Page, name: string | undefined) => {
    if (name) await target.screenshot({ path: join(docsDir, name) });
  };

  async function segment(id: string, action: (seg: Segment) => Promise<void>, pickClip?: () => string): Promise<void> {
    const seg = segments.get(id);
    if (!seg) throw new Error(`narration.json has no segment ${id}`);
    const startMs = Date.now() - t0;
    await test.step(id, async () => {
      await action(seg);
      const clip = pickClip ? pickClip() : id;
      const seconds = durations[clip];
      if (seconds === undefined) throw new Error(`durations.json has no clip ${clip}; run synthesize.ps1`);
      const audioMs = Math.round(seconds * 1000);
      const remaining = startMs + audioMs + GAP_MS - (Date.now() - t0);
      if (remaining > 0) await page.waitForTimeout(remaining);
      const text = clip.endsWith("-live") && seg.liveText ? seg.liveText : seg.text;
      timeline.push({ id, clip, text, startMs, endMs: Date.now() - t0, audioMs });
    });
  }

  const nav = () => page.getByRole("navigation", { name: "Primary" });
  const command = async (value: string) => {
    const input = page.getByLabel("Command", { exact: true });
    await input.fill(value);
    await input.press("Enter");
  };

  // CRT effects are on by default (the redesigned look is part of the demo).
  // Set NIGHTLINE_MEDIA_CRT=off if scanlines make text hard to read after compression.
  const crt = process.env.NIGHTLINE_MEDIA_CRT === "off" ? "off" : "on";
  await page.addInitScript((value) => window.localStorage.setItem("nightline:ui:crt", value), crt);
  observed.crtEffects = crt;

  await segment("intro", async (seg) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "NIGHTLINE BBS" })).toBeVisible();
    await expect(page.getByTestId("terminal-shell")).toHaveAttribute("data-crt", crt);
    // Let the modem BootSequence play out (it finishes within 1.5 s).
    await expect(page.getByTestId("connection-lines")).toHaveAttribute("data-state", "done");
    await expect(page.getByTestId("connection-status")).toHaveAttribute("data-status", "online");
    await expect(page.getByTestId("local-mode-badge")).toHaveCount(0);
    await page.waitForTimeout(1500);
    await shot(page, seg.screenshot);
  });

  await segment("guest-entry", async (seg) => {
    await page.getByRole("button", { name: "Enter BBS" }).first().click();
    await expect(page.getByRole("heading", { level: 2, name: "Guest entry" })).toBeVisible();
    await page.getByLabel("Handle", { exact: true }).pressSequentially(HANDLE, { delay: 60 });
    await page.getByRole("button", { name: "Enter as guest" }).click();
    await expect(page).toHaveURL(/\/boards$/);
    await expect(page.getByTestId("session-identity")).toContainText(`${HANDLE} [guest]`);
    // Show the BBS main menu, then pick Boards from it.
    await nav().getByRole("link", { name: "Terminal", exact: true }).click();
    const menu = page.getByRole("navigation", { name: "Main menu" });
    await expect(menu).toBeVisible();
    await page.waitForTimeout(2500);
    await menu.getByRole("link", { name: "Boards", exact: true }).click();
    await expect(page).toHaveURL(/\/boards$/);
    await expect(page.getByRole("link", { name: "Tech Talk", exact: true })).toBeVisible();
    await expect(page.getByTestId("board-tag")).toHaveCount(5);
    await shot(page, seg.screenshot);
  });

  await segment("thread", async (seg) => {
    await page.getByRole("link", { name: "Tech Talk", exact: true }).click();
    await expect(page).toHaveURL(/\/boards\/TECH_TALK$/);
    // Prefer seeded threads over earlier smoke or demo posts.
    const posts = page.getByTestId("board-post").filter({ hasNotText: /Smoke test|Demo post/ });
    await expect(posts.first()).toBeVisible();
    const link = posts.first().getByRole("link").first();
    observed.threadOpened = ((await link.textContent()) ?? "").trim();
    await link.click();
    await expect(page.getByTestId("thread-root")).toBeVisible();
    await shot(page, seg.screenshot);
  });

  let threadPath = "";
  await segment("compose", async (seg) => {
    await page.getByRole("link", { name: "Back to board" }).click();
    await page.getByRole("link", { name: "Start a new discussion" }).click();
    await expect(page).toHaveURL(/\/compose\/TECH_TALK$/);
    await page.getByLabel("Title", { exact: true }).fill(ROOT_TITLE);
    await page.locator('textarea[name="content"]').fill(ROOT_CONTENT);
    await shot(page, seg.screenshot);
    await page.getByRole("button", { name: "Post message" }).click();
    await expect(page.getByTestId("composer-success")).toContainText("Message posted.");
    await page.getByRole("link", { name: "Open your new thread" }).click();
    await expect(page.getByRole("heading", { level: 1, name: ROOT_TITLE })).toBeVisible();
    threadPath = new URL(page.url()).pathname;
    observed.thread = threadPath;
  });

  await segment("reply", async () => {
    await page.getByRole("link", { name: "Reply to this thread" }).click();
    await page.locator('textarea[name="content"]').fill(REPLY_CONTENT);
    await page.getByRole("button", { name: "Post reply" }).click();
    await expect(page.getByTestId("composer-success")).toContainText("Reply posted.");
    await page.goto(threadPath);
    await expect(page.getByRole("heading", { level: 1, name: ROOT_TITLE })).toBeVisible();
    await expect(page.getByTestId("thread-reply").filter({ hasText: REPLY_CONTENT })).toHaveCount(1);
    observed.persistedAfterReload = true;
  });

  // Answers accumulate in the console transcript; the newest one is last.
  const modes: string[] = [];
  const responses = () => page.getByTestId("sysop-response");
  const latest = () => responses().last();
  const sources = () => latest().getByRole("list", { name: "Cited discussions" }).locator('a[href^="/threads/"]');
  const ask = async () => {
    const before = await responses().count();
    await page.getByRole("button", { name: /^TRENDING\b/ }).click();
    await expect(responses()).toHaveCount(before + 1, { timeout: 45_000 });
    await expect(page.getByTestId("sysop-typing")).toHaveCount(0);
    const mode = ((await latest().getByTestId("sysop-mode").textContent()) ?? "").trim();
    modes.push(mode);
    return mode;
  };
  await segment("sysop-ask", async (seg) => {
    await nav().getByRole("link", { name: "Sysop" }).click();
    await expect(page).toHaveURL(/\/sysop$/);
    await expect(page.getByTestId("sysop-boot")).toHaveAttribute("data-state", "done");
    await expect(page.getByTestId("sysop-welcome")).toBeVisible();
    await expect(page.getByTestId("sysop-link-label")).not.toHaveText("CHECKING...");
    observed.sysopLink = ((await page.getByTestId("sysop-link-label").textContent()) ?? "").trim();
    await page.waitForTimeout(1500);
    await shot(page, seg.screenshot);
    const first = await ask();
    const firstSources = await sources().count();
    observed.sysopFirstCitations = firstSources;
    if (first !== "LIVE AI" || firstSources === 0) {
      // Cold start (FALLBACK) or a no-match answer: ask once more before the screenshot.
      await ask();
    }
    observed.sysopModes = modes;
    observed.sysopAvailability = ((await latest().getByTestId("sysop-availability").textContent()) ?? "").trim();
    await latest().scrollIntoViewIfNeeded();
  });

  const shownMode = () => modes[modes.length - 1] ?? "";
  await segment(
    "sysop-answer",
    async (seg) => {
      const citationCount = await sources().count();
      observed.sysopModeShown = shownMode();
      observed.sysopCitations = citationCount;
      expect(citationCount).toBeGreaterThan(0);
      // Wait for the typed reveal to finish (capped at 1.2 s) before the screenshot.
      await page.waitForTimeout(1500);
      await latest().scrollIntoViewIfNeeded();
      await shot(page, seg.screenshot);
    },
    () => (shownMode() === "LIVE AI" ? "sysop-answer-live" : "sysop-answer"),
  );

  await segment("citation", async () => {
    const first = sources().first();
    observed.citationOpened = (await first.getAttribute("href")) ?? "";
    await first.click();
    await expect(page.getByTestId("thread-root")).toBeVisible();
  });

  await segment("commands", async (seg) => {
    await command("BOARDS");
    await expect(page).toHaveURL(/\/boards$/);
    await page.waitForTimeout(2500);
    await command("SEARCH serverless");
    await expect(page).toHaveURL(/\/search\?q=serverless/);
    await expect(page.getByTestId("search-result").or(page.getByTestId("search-empty")).first()).toBeVisible();
    observed.searchResultsShown = await page.getByTestId("search-result").count();
    await page.waitForTimeout(1500);
    // Show the transcript and the command line at the bottom of the viewport.
    await page.getByLabel("Command", { exact: true }).evaluate((el) => el.scrollIntoView({ block: "end" }));
    await shot(page, seg.screenshot);
  });

  await segment("status", async (seg) => {
    await nav().getByRole("link", { name: "Status" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "System Status" })).toBeVisible();
    await expect(page.getByTestId("status-ai")).not.toHaveText("");
    await expect(page.getByTestId("status-bbs-row")).toHaveAttribute("data-indicator", /.+/);
    const values: string[] = [];
    for (const id of ["status-boards", "status-threads", "status-messages", "status-ai", "status-backend", "status-version"]) {
      const indicator = (await page.getByTestId(`${id}-row`).getAttribute("data-indicator")) ?? "";
      values.push(`${id}=${((await page.getByTestId(id).textContent()) ?? "").trim()} [${indicator}]`);
    }
    observed.status = values;
    await shot(page, seg.screenshot);
  });

  await segment("codebreaker", async (seg) => {
    await nav().getByRole("link", { name: "Game" }).click();
    await expect(page.getByTestId("game-frame")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "NIGHTLINE CODEBREAKER" })).toBeVisible();
    await shot(page, seg.screenshot);
  });

  await segment("library", async (seg) => {
    const libraryLink = nav().getByRole("link", { name: "Library" });
    if ((await libraryLink.count()) > 0) await libraryLink.click();
    else await page.goto("/library");
    await expect(page.getByRole("heading", { level: 1, name: "FILE AREA" })).toBeVisible();
    await expect(page.getByTestId("library-available").first()).toHaveText("AVAILABLE");
    observed.libraryAvailable = await page.getByTestId("library-available").count();
    await shot(page, seg.screenshot);
  });

  await segment("architecture", async () => {
    await page.getByRole("button", { name: "Log out" }).click();
    await expect(page.getByTestId("session-identity")).toHaveCount(0);
    // Leave the live origin first: its Content-Security-Policy blocks the slide's inline styles.
    await page.goto("about:blank");
    await page.setContent(slideHtml("Architecture", ARCHITECTURE_SLIDE));
  });

  await segment("kiro", async () => {
    await page.setContent(slideHtml("Built with Kiro", KIRO_SLIDE));
  });

  const result = {
    recordedAt: new Date(t0).toISOString(),
    liveUrl,
    observed,
    totalMs: Date.now() - t0,
    timeline,
  };
  writeFileSync(join(outDir, "timeline.json"), JSON.stringify(result, null, 2));
  console.log(`[media] observed: ${JSON.stringify(observed)}`);
  console.log(`[media] total ${(result.totalMs / 1000).toFixed(1)} s, ${timeline.length} segments`);
});
