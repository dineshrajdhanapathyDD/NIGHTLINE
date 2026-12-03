// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../app/config";
import type { ApiClient } from "../../lib/api/client";
import { ApiError } from "../../lib/api/errors";
import type { SysopResponse as SysopResponseData } from "../../lib/api/schemas";
import { LOCAL_MODE_LABEL } from "../../lib/local/fallback";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { deferred, LOCAL_CONFIG, localClient } from "../community/testing";
import { retryAfterText, SysopPanel, validSysopQuestion } from "./SysopPanel";
import { ADVISORY_LABEL, citationHref, describeAvailability, MODE_LABELS, splitAdvisory } from "./SysopResponse";

const AWS_CONFIG: AppConfig = { ...LOCAL_CONFIG, apiBaseUrl: "https://bbs.example.test/api", localMode: false };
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
  render(
    <FeatureProvider config={config} client={client}>
      <SessionProvider>
        <RouterProvider router={router} />
      </SessionProvider>
    </FeatureProvider>,
  );
  return { router, user: userEvent.setup() };
}

async function signedIn(): Promise<ApiClient> {
  const client = localClient();
  await client.createSession({ handle: "NightOwl", accountType: "guest" });
  return client;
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SysopPanel", () => {
  it("links to guest entry instead of the form when no session is active", async () => {
    setup(localClient());
    const link = await screen.findByRole("link", { name: "Enter as a guest" });
    expect(link.getAttribute("href")).toBe("/enter");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("answers the community example from local sample data with fallback mode, local label, and thread citations", async () => {
    const client = await signedIn();
    const { user } = setup(client);
    await user.click(await screen.findByRole("button", { name: "What is everyone discussing today?" }));

    expect(screen.getByRole("textbox", { name: "Question" })).toHaveProperty("value", "What is everyone discussing today?");
    const response = await screen.findByTestId("sysop-response");
    expect(within(response).getByTestId("sysop-mode").textContent).toBe(MODE_LABELS.fallback);
    expect(within(response).getByTestId("sysop-local").textContent).toBe(LOCAL_MODE_LABEL);
    expect(within(response).getByTestId("sysop-availability").textContent).toMatch(/^Local mode:/);
    expect(within(response).getByRole("time").getAttribute("dateTime")).toMatch(/Z$/);
    expect(within(response).getByTestId("sysop-answer").textContent).toMatch(/^Recent retrieved NIGHTLINE activity/);

    const links = within(within(response).getByRole("list", { name: "Cited discussions" })).getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("href")).toMatch(/^\/threads\/[0-9a-f-]+(#post-[0-9a-f-]+)?$/);
      expect(link.textContent).toMatch(/^[A-Z_]+: .+/);
    }
  });

  it("submits a question passed in router state by the SYSOP command exactly once", async () => {
    const client = await signedIn();
    const askSysop = vi.spyOn(client, "askSysop");
    setup(client, { pathname: "/sysop", state: { question: "Find discussions about serverless" } });

    await screen.findByTestId("sysop-response");
    expect(askSysop).toHaveBeenCalledTimes(1);
    expect(askSysop.mock.calls[0]?.[0]).toEqual({ question: "Find discussions about serverless" });
    expect(screen.getByRole("textbox", { name: "Question" })).toHaveProperty("value", "Find discussions about serverless");
  });

  it("validates the 1-1,000 character limit with a live count and sends nothing when invalid", async () => {
    const client = await signedIn();
    const askSysop = vi.spyOn(client, "askSysop");
    const { user } = setup(client);
    const field = await screen.findByRole("textbox", { name: "Question" });

    await user.click(screen.getByRole("button", { name: "Ask the Sysop" }));
    expect(screen.getByText("Enter a question of 1-1000 characters.")).toBeTruthy();
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(askSysop).not.toHaveBeenCalled();

    await user.type(field, "  hello  ");
    expect(screen.getByTestId("question-count").textContent).toBe("5 / 1000 characters");
  });

  it("announces loading, preserves the question on failure, shows Retry-After guidance, and retries", async () => {
    const client = await signedIn();
    const pending = deferred<SysopResponseData>();
    const askSysop = vi
      .spyOn(client, "askSysop")
      .mockRejectedValueOnce(unavailable(503, 30))
      .mockReturnValueOnce(pending.promise);
    const { user } = setup(client);
    const field = await screen.findByRole("textbox", { name: "Question" });
    await user.type(field, "Summarize the latest Cloud Lab discussions");
    await user.click(screen.getByRole("button", { name: "Ask the Sysop" }));

    expect((await screen.findByRole("alert")).textContent).toContain("The Sysop is temporarily unavailable.");
    expect(screen.getByTestId("sysop-retry-after").textContent).toBe("Try again in 30 seconds.");
    expect(field).toHaveProperty("value", "Summarize the latest Cloud Lab discussions");

    await user.click(screen.getByRole("button", { name: "Retry question" }));
    expect(screen.getByRole("status").textContent).toBe("Asking the Sysop...");
    pending.resolve(liveResponse("Back online."));
    await screen.findByTestId("sysop-response");
    expect(askSysop).toHaveBeenCalledTimes(2);
    expect(askSysop.mock.calls[1]?.[0]).toEqual({ question: "Summarize the latest Cloud Lab discussions" });
  });

  it("renders a live answer as text with a distinct advisory label and no local label in AWS mode", async () => {
    const client = await signedIn();
    const payload = '<img src=x onerror="alert(1)">';
    vi.spyOn(client, "askSysop").mockResolvedValue(liveResponse(`${ADVISORY_LABEL}: ${payload} looks off-topic.`));
    const { user } = setup(client, "/sysop", AWS_CONFIG);
    await user.type(await screen.findByRole("textbox", { name: "Question" }), "Should this be moderated?");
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

  it("builds citation links, availability text, and advisory splits", () => {
    expect(citationHref({ boardId: "CLOUD_LAB", label: "Cloud Lab board" })).toBe("/boards/CLOUD_LAB");
    expect(citationHref({ boardId: "CLOUD_LAB", threadId: ROOT, postId: ROOT, label: "x" })).toBe(`/threads/${ROOT}`);
    expect(describeAvailability({ status: "degraded", reason: "LIVE_AI_TIMEOUT" })).toBe("The live AI did not respond in time.");
    expect(describeAvailability({ status: "degraded", reason: "LIVE_AI_OUTPUT_LIMIT" }))
      .toBe("The live AI answer was cut off at its length limit.");
    expect(describeAvailability({ status: "degraded", reason: "LIVE_AI_UNGROUNDED" }))
      .toBe("The live AI answered without retrieving any NIGHTLINE posts.");
    expect(describeAvailability({ status: "degraded", reason: "NEW_CODE" })).toContain("Reason: NEW_CODE");
    expect(splitAdvisory("plain")).toEqual({ advisory: false, text: "plain" });
  });
});
