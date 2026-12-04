// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../app/config";
import type { ApiClient } from "../../lib/api/client";
import { ApiError } from "../../lib/api/errors";
import type { SysopResponse as SysopResponseData, SystemStatus } from "../../lib/api/schemas";
import { LOCAL_MODE_LABEL } from "../../lib/local/fallback";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { deferred, LOCAL_CONFIG, localClient } from "../community/testing";
import {
  HISTORY_LIMIT,
  LINK_LABELS,
  pushHistory,
  resetSysopBootMemory,
  retryAfterText,
  SysopPanel,
  sysopLinkLabel,
  validSysopQuestion,
} from "./SysopPanel";
import { ADVISORY_LABEL, citationHref, describeAvailability, MODE_LABELS, splitAdvisory } from "./SysopResponse";
import { TRENDING_QUESTION } from "./sysopCommands";

const AWS_CONFIG: AppConfig = { ...LOCAL_CONFIG, apiBaseUrl: "https://bbs.example.test/api", localMode: false, statusEnabled: true };
const ROOT = "5eed0000-0000-4000-8000-000000000001";
const REPLY = "5eed0000-0000-4000-8000-000000000002";

type Entry = string | { pathname: string; state: unknown };

function setup(client: ApiClient, entry: Entry = "/sysop", config: AppConfig = LOCAL_CONFIG) {
  const router = createMemoryRouter(
    [
      { path: "/sysop", element: <SysopPanel /> },
      { path: "*", element: <p>Other route</p> },
    ],
    { initialEntries: [entry] },
  );
  const view = render(
    <FeatureProvider config={config} client={client}>
      <SessionProvider>
        <RouterProvider router={router} />
      </SessionProvider>
    </FeatureProvider>,
  );
  return { router, view, user: userEvent.setup() };
}

async function signedIn(): Promise<ApiClient> {
  const client = localClient();
  await client.createSession({ handle: "NightOwl", accountType: "guest" });
  return client;
}

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reduce && query.includes("reduce"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function unavailable(status: 429 | 503, retryAfter: number | null): ApiError {
  return new ApiError({
    kind: "http",
    status,
    code: status === 429 ? "RATE_LIMITED" : "SYSOP_UNAVAILABLE",
    message: "The Sysop is temporarily unavailable. Try again shortly.",
    requestId: "req-sysop-0001",
    retryAfter,
  });
}

function liveResponse(answer: string): SysopResponseData {
  return {
    answer,
    mode: "live",
    citations: [
      { boardId: "TECH_TALK", threadId: ROOT, postId: ROOT, label: "Preserving a terminal workflow" },
      { boardId: "TECH_TALK", threadId: ROOT, postId: REPLY, label: "Reply by Owl" },
    ],
    observedAt: "2026-12-02T10:25:30.123Z",
    availability: { status: "available", reason: null },
  };
}

function systemStatus(ai: string, unavailableList: readonly string[] = []): SystemStatus {
  return {
    bbsName: "NIGHTLINE",
    sessionHandle: "NightOwl",
    counts: { boards: 5, threads: 10, messages: 20 },
    ai: { status: ai, checkedAt: null },
    backend: { status: "online" },
    serverTime: "2026-12-02T10:25:30.123Z",
    version: null,
    observedAt: "2026-12-02T10:25:30.123Z",
    unavailable: unavailableList,
  };
}

const field = () => screen.findByRole("textbox", { name: "Question" });
const linkLabel = () => screen.getByTestId("sysop-link-label").textContent;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetSysopBootMemory();
});

describe("SysopPanel session and startup", () => {
  it("links to guest entry instead of the console when no session is active", async () => {
    setup(localClient());
    const link = await screen.findByRole("link", { name: "Enter as a guest" });
    expect(link.getAttribute("href")).toBe("/enter");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("runs a skippable startup log once per session, then types the welcome line", async () => {
    const client = await signedIn();
    const first = setup(client);
    const boot = await screen.findByTestId("sysop-boot");
    expect(within(boot).getByRole("list", { name: "Sysop startup" }).textContent).toContain("SYSOP v1.0");
    expect(screen.queryByTestId("sysop-welcome")).toBeNull();

    await first.user.click(screen.getByRole("button", { name: "Skip Sysop startup" }));
    expect(boot.getAttribute("data-state")).toBe("done");
    const items = within(boot).getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["SYSOP v1.0", "LOADING COMMUNITY INDEX...", "CONNECTED (LOCAL MODE)"]);
    const welcome = await screen.findByTestId("sysop-welcome");
    expect(welcome.textContent).toContain("Welcome, NightOwl.");

    first.view.unmount();
    setup(client);
    expect(await screen.findByTestId("sysop-welcome")).toBeTruthy();
    expect(screen.queryByTestId("sysop-boot")).toBeNull();
  });

  it("shows the whole startup log and welcome at once under reduced motion", async () => {
    stubReducedMotion(true);
    setup(await signedIn());
    const boot = await screen.findByTestId("sysop-boot");
    expect(boot.getAttribute("data-state")).toBe("done");
    expect(screen.queryByRole("button", { name: "Skip Sysop startup" })).toBeNull();
    const welcome = await screen.findByTestId("sysop-welcome");
    expect(welcome.getAttribute("data-typing")).toBe("done");
  });
});

describe("SysopPanel link indicator", () => {
  it("shows LOCAL MODE in Local_Mode without claiming a live link", async () => {
    const client = await signedIn();
    const status = vi.spyOn(client, "getSystemStatus");
    setup(client);
    await field();
    expect(linkLabel()).toBe(LINK_LABELS.local);
    expect(status).not.toHaveBeenCalled();
  });

  it.each([
    ["live", [], LINK_LABELS.live],
    ["fallback", [], LINK_LABELS.fallback],
    ["unknown", [], LINK_LABELS.unavailable],
    ["live", ["ai"], LINK_LABELS.unavailable],
  ] as const)("maps ai.status %s (unavailable %j) to %s after CHECKING...", async (ai, list, expected) => {
    const client = await signedIn();
    const pending = deferred<SystemStatus>();
    vi.spyOn(client, "getSystemStatus").mockReturnValue(pending.promise);
    setup(client, "/sysop", AWS_CONFIG);
    await field();
    expect(linkLabel()).toBe(LINK_LABELS.checking);
    pending.resolve(systemStatus(ai, list));
    await waitFor(() => expect(linkLabel()).toBe(expected));
    expect(document.body.textContent).not.toMatch(/\bONLINE\b/);
  });

  it("shows UNAVAILABLE, never ONLINE, when the status request fails", async () => {
    const client = await signedIn();
    vi.spyOn(client, "getSystemStatus").mockRejectedValue(unavailable(503, null));
    setup(client, "/sysop", AWS_CONFIG);
    await field();
    await waitFor(() => expect(linkLabel()).toBe(LINK_LABELS.unavailable));
    expect(document.body.textContent).not.toMatch(/\bONLINE\b/);
  });

  it("shows UNAVAILABLE without a request when the status route is disabled", async () => {
    const client = await signedIn();
    const status = vi.spyOn(client, "getSystemStatus");
    setup(client, "/sysop", { ...AWS_CONFIG, statusEnabled: false });
    await field();
    expect(linkLabel()).toBe(LINK_LABELS.unavailable);
    expect(status).not.toHaveBeenCalled();
  });
});

describe("SysopPanel shortcuts and transcript", () => {
  it("answers TRENDING from local sample data with fallback mode, local label, and thread SOURCES", async () => {
    const client = await signedIn();
    const askSysop = vi.spyOn(client, "askSysop");
    const { user } = setup(client);
    await user.click(await screen.findByRole("button", { name: /^TRENDING/ }));

    const response = await screen.findByTestId("sysop-response");
    expect(askSysop).toHaveBeenCalledTimes(1);
    expect(askSysop.mock.calls[0]?.[0]).toEqual({ question: TRENDING_QUESTION });
    const transcript = screen.getByRole("log", { name: "Sysop transcript" });
    expect(within(transcript).getByTestId("sysop-user-line").textContent).toContain("> you@nightline: TRENDING");
    expect(within(transcript).getByTestId("sysop-sent-question").textContent).toBe(`asks: ${TRENDING_QUESTION}`);

    expect(within(response).getByTestId("sysop-mode").textContent).toBe(MODE_LABELS.fallback);
    expect(within(response).getByTestId("sysop-local").textContent).toBe(LOCAL_MODE_LABEL);
    expect(within(response).getByTestId("sysop-availability").textContent).toMatch(/^Local mode:/);
    expect(within(response).getByRole("time").getAttribute("dateTime")).toMatch(/Z$/);
    expect(within(response).getByTestId("sysop-answer").textContent).toMatch(/^Recent retrieved NIGHTLINE activity/);
    expect(within(response).getByRole("heading", { name: "SOURCES" })).toBeTruthy();

    const links = within(within(response).getByRole("list", { name: "Cited discussions" })).getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("href")).toMatch(/^\/threads\/[0-9a-f-]+(#post-[0-9a-f-]+)?$/);
      expect(link.textContent).toMatch(/^[A-Z_]+: .+/);
    }
  });

  it("maps each typed shortcut to its real question; HELP and CLEAR send nothing", async () => {
    const client = await signedIn();
    const askSysop = vi.spyOn(client, "askSysop");
    const { user } = setup(client);
    const input = await field();

    await user.type(input, "HELP{Enter}");
    expect(within(screen.getByTestId("sysop-help")).getByText("SUMMARIZE <BOARD_ID>")).toBeTruthy();
    expect(askSysop).not.toHaveBeenCalled();
    expect(input).toHaveProperty("value", "");

    await user.type(input, "trending{Enter}");
    await waitFor(() => expect(screen.getAllByTestId("sysop-response")).toHaveLength(1));
    await user.type(input, "summarize cloud_lab{Enter}");
    await waitFor(() => expect(screen.getAllByTestId("sysop-response")).toHaveLength(2));
    await user.type(input, "FIND old modems{Enter}");
    await waitFor(() => expect(screen.getAllByTestId("sysop-response")).toHaveLength(3));
    expect(askSysop.mock.calls.map((call) => call[0])).toEqual([
      { question: TRENDING_QUESTION },
      { question: "Summarize the latest Cloud Lab discussions", boardId: "CLOUD_LAB" },
      { question: "Find discussions about old modems" },
    ]);

    await user.type(input, "CLEAR{Enter}");
    expect(screen.queryByTestId("sysop-response")).toBeNull();
    expect(screen.getByTestId("sysop-empty")).toBeTruthy();
    expect(askSysop).toHaveBeenCalledTimes(3);
  });

  it("suggests the closest board for a SUMMARIZE typo and rejects unknown slash commands and empty input", async () => {
    const client = await signedIn();
    const askSysop = vi.spyOn(client, "askSysop");
    const { user } = setup(client);
    const input = await field();

    await user.click(screen.getByRole("button", { name: "Ask the Sysop" }));
    expect(screen.getByTestId("sysop-input-error").textContent).toContain("Enter a question of 1-1000 characters.");
    expect(input.getAttribute("aria-invalid")).toBe("true");

    await user.type(input, "SUMMARIZE CLOUD_LB{Enter}");
    const error = screen.getByTestId("sysop-input-error");
    expect(error.textContent).toContain("Did you mean SUMMARIZE CLOUD_LAB?");
    expect(input.getAttribute("aria-describedby")).toContain(error.id);
    expect(input).toHaveProperty("value", "SUMMARIZE CLOUD_LB");

    await user.clear(input);
    await user.type(input, "/join{Enter}");
    expect(screen.getByTestId("sysop-input-error").textContent).toContain("Unknown command /join.");
    expect(askSysop).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, "  hello  ");
    expect(screen.getByTestId("question-count").textContent).toBe("5 / 1000 characters");
  });

  it("submits a question passed in router state by the SYSOP command exactly once", async () => {
    const client = await signedIn();
    const askSysop = vi.spyOn(client, "askSysop");
    setup(client, { pathname: "/sysop", state: { question: "Find discussions about serverless" } });

    await screen.findByTestId("sysop-response");
    expect(askSysop).toHaveBeenCalledTimes(1);
    expect(askSysop.mock.calls[0]?.[0]).toEqual({ question: "Find discussions about serverless" });
    expect(screen.getByTestId("sysop-user-line").textContent).toContain("Find discussions about serverless");
  });

  it("shows the typing indicator while a request is in flight and keeps the transcript a polite log", async () => {
    const client = await signedIn();
    const pending = deferred<SysopResponseData>();
    vi.spyOn(client, "askSysop").mockReturnValue(pending.promise);
    const { user } = setup(client, "/sysop", AWS_CONFIG);
    await user.type(await field(), "What changed on Tech Talk?{Enter}");

    const typing = screen.getByTestId("sysop-typing");
    expect(typing.getAttribute("role")).toBe("status");
    expect(typing.textContent).toContain("SYSOP is retrieving posts");
    expect(within(typing).getByRole("progressbar", { name: "Retrieving posts" })).toBeTruthy();
    expect(within(typing).getByTestId("blinking-cursor")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ask the Sysop" })).toHaveProperty("disabled", true);

    const answer = "Tech Talk is discussing terminal workflows.";
    pending.resolve(liveResponse(answer));
    const response = await screen.findByTestId("sysop-response");
    expect(screen.queryByTestId("sysop-typing")).toBeNull();

    const log = screen.getByRole("log", { name: "Sysop transcript" });
    expect(log.getAttribute("aria-live")).toBe("polite");
    expect(log.contains(response)).toBe(true);
    // Assistive tech gets the full answer on the first render, while the visual reveal still types.
    expect(within(response).getByTestId("sysop-answer").textContent).toBe(answer);
    expect(within(response).getByTestId("sysop-answer").className).toContain("sr-only");
    expect(within(response).getByTestId("sysop-answer-typing").getAttribute("data-typing")).toBe("typing");
  });

  it("renders the answer as plain visible text at once under reduced motion", async () => {
    stubReducedMotion(true);
    const client = await signedIn();
    vi.spyOn(client, "askSysop").mockResolvedValue(liveResponse("Instant answer."));
    const { user } = setup(client, "/sysop", AWS_CONFIG);
    await user.type(await field(), "Anything new?{Enter}");
    const answer = within(await screen.findByTestId("sysop-response")).getByTestId("sysop-answer");
    expect(answer.textContent).toBe("Instant answer.");
    expect(answer.className).not.toContain("sr-only");
    expect(screen.queryByTestId("sysop-answer-typing")).toBeNull();
  });

  it("keeps the question on failure, shows a toast with Retry-After guidance, and retries", async () => {
    const client = localClient();
    await client.createSession({ handle: "NightOwl", accountType: "guest" });
    const pending = deferred<SysopResponseData>();
    const askSysop = vi
      .spyOn(client, "askSysop")
      .mockRejectedValueOnce(unavailable(503, 30))
      .mockReturnValueOnce(pending.promise);
    const { user } = setup(client);
    const input = await field();
    await user.type(input, "Summarize the latest Cloud Lab discussions{Enter}");

    const toast = await screen.findByTestId("sysop-error");
    expect(toast.getAttribute("role")).toBe("alert");
    expect(toast.textContent).toContain("The Sysop is temporarily unavailable.");
    expect(toast.textContent).toContain("req-sysop-0001");
    expect(screen.getByTestId("sysop-retry-after").textContent).toBe("Try again in 30 seconds.");
    expect(input).toHaveProperty("value", "Summarize the latest Cloud Lab discussions");

    await user.click(screen.getByRole("button", { name: "Retry question" }));
    expect(screen.getByTestId("sysop-typing")).toBeTruthy();
    expect(screen.queryByTestId("sysop-error")).toBeNull();
    pending.resolve(liveResponse("Back online."));
    await screen.findByTestId("sysop-response");
    expect(askSysop).toHaveBeenCalledTimes(2);
    expect(askSysop.mock.calls[1]?.[0]).toEqual({ question: "Summarize the latest Cloud Lab discussions" });
    expect(screen.getAllByTestId("sysop-user-line")).toHaveLength(1);
  });

  it("recalls command history with Up and Down without sending anything", async () => {
    const client = await signedIn();
    const askSysop = vi.spyOn(client, "askSysop");
    const { user } = setup(client);
    const input = await field();
    await user.type(input, "HELP{Enter}");
    await user.type(input, "trending{Enter}");
    await screen.findByTestId("sysop-response");
    await user.type(input, "draft");

    await user.keyboard("{ArrowUp}");
    expect(input).toHaveProperty("value", "trending");
    await user.keyboard("{ArrowUp}");
    expect(input).toHaveProperty("value", "HELP");
    await user.keyboard("{ArrowUp}");
    expect(input).toHaveProperty("value", "HELP");
    await user.keyboard("{ArrowDown}");
    expect(input).toHaveProperty("value", "trending");
    await user.keyboard("{ArrowDown}");
    expect(input).toHaveProperty("value", "draft");
    expect(askSysop).toHaveBeenCalledTimes(1);
    expect(screen.getAllByTestId("sysop-help")).toHaveLength(1);
  });

  it("renders a live answer as text with a distinct advisory label and no local label in AWS mode", async () => {
    const client = await signedIn();
    vi.spyOn(client, "getSystemStatus").mockResolvedValue(systemStatus("live"));
    const payload = '<img src=x onerror="alert(1)">';
    vi.spyOn(client, "askSysop").mockResolvedValue(liveResponse(`${ADVISORY_LABEL}: ${payload} looks off-topic.`));
    const { user } = setup(client, "/sysop", AWS_CONFIG);
    await user.type(await field(), "Should this be moderated?");
    await user.click(screen.getByRole("button", { name: "Ask the Sysop" }));

    const response = await screen.findByTestId("sysop-response");
    expect(within(response).getByTestId("sysop-mode").textContent).toBe("LIVE AI");
    expect(within(response).queryByTestId("sysop-local")).toBeNull();
    expect(within(response).getByTestId("sysop-advisory").textContent).toBe(ADVISORY_LABEL);
    expect(within(response).getByTestId("sysop-answer").textContent).toBe(`${payload} looks off-topic.`);
    expect(response.querySelector("img")).toBeNull();
    const links = within(response).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual([`/threads/${ROOT}`, `/threads/${ROOT}#post-${REPLY}`]);
    expect(links[0]?.textContent).toBe("TECH_TALK: Preserving a terminal workflow");
    expect(links[1]?.textContent).toBe("TECH_TALK: Reply by Owl");
  });
});

describe("Sysop helpers", () => {
  it("validates trimmed question length in code points", () => {
    expect(validSysopQuestion("   ")).toBeNull();
    expect(validSysopQuestion(" hi ")).toBe("hi");
    expect(validSysopQuestion("a".repeat(1000))).toHaveLength(1000);
    expect(validSysopQuestion("a".repeat(1001))).toBeNull();
  });

  it("explains Retry-After only for 429 and 503", () => {
    expect(retryAfterText(unavailable(429, 1))).toBe("Try again in 1 second.");
    expect(retryAfterText(unavailable(503, null))).toBe("Wait a moment, then retry.");
    expect(retryAfterText(new ApiError({ kind: "http", status: 400, code: "VALIDATION_ERROR", message: "x" }))).toBeNull();
  });

  it("maps status to link labels and caps history at the limit", () => {
    expect(sysopLinkLabel(systemStatus("live"))).toBe("LIVE AI READY");
    expect(sysopLinkLabel(systemStatus("fallback"))).toBe("FALLBACK MODE");
    expect(sysopLinkLabel(systemStatus("fallback", ["ai"]))).toBe("UNAVAILABLE");
    let history: readonly string[] = [];
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) history = pushHistory(history, `q${i}`);
    expect(history).toHaveLength(HISTORY_LIMIT);
    expect(history[0]).toBe("q5");
    expect(pushHistory(history, `q${HISTORY_LIMIT + 4}`)).toBe(history);
  });

  it("builds citation links, availability text, and advisory splits", () => {
    expect(citationHref({ boardId: "CLOUD_LAB", label: "Cloud Lab board" })).toBe("/boards/CLOUD_LAB");
    expect(citationHref({ boardId: "CLOUD_LAB", threadId: ROOT, postId: ROOT, label: "x" })).toBe(`/threads/${ROOT}`);
    expect(citationHref({ boardId: "CLOUD_LAB", threadId: ROOT, postId: REPLY, label: "x" })).toBe(`/threads/${ROOT}#post-${REPLY}`);
    expect(describeAvailability({ status: "degraded", reason: "LIVE_AI_TIMEOUT" })).toBe("The live AI did not respond in time.");
    expect(describeAvailability({ status: "degraded", reason: "LIVE_AI_OUTPUT_LIMIT" }))
      .toBe("The live AI answer was cut off at its length limit.");
    expect(describeAvailability({ status: "degraded", reason: "LIVE_AI_UNGROUNDED" }))
      .toBe("The live AI answered without retrieving any NIGHTLINE posts.");
    expect(describeAvailability({ status: "degraded", reason: "NEW_CODE" })).toContain("Reason: NEW_CODE");
    expect(splitAdvisory("plain")).toEqual({ advisory: false, text: "plain" });
  });
});
