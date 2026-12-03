// @vitest-environment jsdom
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../lib/api/client";
import { MessageThread } from "../community/MessageThread";
import { MODERATION_CONFIG, localClient, renderWithSession, sample, serverError } from "../community/testing";
import { reasonError } from "./ReportPostControl";
import { REASON, ROOT } from "./testing";

afterEach(cleanup);

const routes = [{ path: "/threads/:threadId", element: <MessageThread /> }];

async function signedIn(): Promise<ApiClient> {
  const client = localClient(undefined, { moderationEnabled: true });
  await client.createSession({ handle: "NightOwl", accountType: "guest" });
  return client;
}

describe("reasonError", () => {
  it("counts trimmed code points against 10-500", () => {
    expect(reasonError("   ")).toBe("A reason is required.");
    expect(reasonError(" 123456789 ")).toMatch(/at least 10/);
    expect(reasonError("😀".repeat(10))).toBeUndefined();
    expect(reasonError("x".repeat(501))).toMatch(/at most 500/);
  });
});

describe("Report post control", () => {
  it("adds a control to the root and every reply when moderation is enabled", async () => {
    const replies = sample().posts.filter((p) => p.threadId === ROOT && p.postId !== ROOT);
    renderWithSession(await signedIn(), routes, `/threads/${ROOT}`, MODERATION_CONFIG);
    await screen.findByTestId("thread-root");
    expect(screen.getAllByRole("button", { name: /^Report post by / })).toHaveLength(replies.length + 1);
  });

  it("validates with a live count and linked errors, then confirms with the report ID and Open state", async () => {
    const real = await signedIn();
    const reportPost = vi.fn(real.reportPost);
    const { user } = renderWithSession({ ...real, reportPost }, routes, `/threads/${ROOT}`, MODERATION_CONFIG);
    const root = await screen.findByTestId("thread-root");

    await user.click(within(root).getByRole("button", { name: /^Report post by / }));
    const form = await within(root).findByTestId("report-form");
    expect(within(form).getByText("User report")).toBeTruthy();
    const field = within(form).getByLabelText("Reason for report");
    await user.type(field, "  short ");
    expect(within(form).getByTestId("reason-count").textContent).toBe("5 / 500 characters");
    await user.click(within(form).getByRole("button", { name: "Submit report" }));
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const errorId = field.getAttribute("aria-describedby")!.split(" ").at(-1)!;
    expect(document.getElementById(errorId)?.textContent).toMatch(/at least 10/);
    expect(reportPost).not.toHaveBeenCalled();

    await user.clear(field);
    await user.type(field, REASON);
    await user.click(within(form).getByRole("button", { name: "Submit report" }));
    const success = await within(root).findByTestId("report-success");
    const created = await (reportPost.mock.results[0]!.value as ReturnType<ApiClient["reportPost"]>);
    expect(within(success).getByTestId("report-id").textContent).toBe(created.report.reportId);
    expect(within(success).getByText("Open")).toBeTruthy();
    expect(within(success).getByText("User report")).toBeTruthy();
    expect(reportPost).toHaveBeenCalledWith(ROOT, { reason: REASON }, { intent: expect.anything() });
    expect(document.activeElement).toBe(success);
  });

  it("keeps the reason on error and retries the same intent", async () => {
    const real = await signedIn();
    const reportPost = vi.fn<ApiClient["reportPost"]>().mockRejectedValueOnce(serverError()).mockImplementation(real.reportPost);
    const { user } = renderWithSession({ ...real, reportPost }, routes, `/threads/${ROOT}`, MODERATION_CONFIG);
    const root = await screen.findByTestId("thread-root");
    await user.click(within(root).getByRole("button", { name: /^Report post by / }));
    await user.type(await within(root).findByLabelText("Reason for report"), REASON);
    await user.click(within(root).getByRole("button", { name: "Submit report" }));
    expect((await within(root).findByRole("alert")).textContent).toContain("Request ID: req-test-0001");
    expect((within(root).getByLabelText("Reason for report") as HTMLTextAreaElement).value).toBe(REASON);

    await user.click(within(root).getByRole("button", { name: "Submit report" }));
    await within(root).findByTestId("report-success");
    expect(reportPost).toHaveBeenCalledTimes(2);
    expect(reportPost.mock.calls[1]?.[2]?.intent).toBe(reportPost.mock.calls[0]?.[2]?.intent);
  });

  it("asks an anonymous visitor to enter before reporting", async () => {
    const { user } = renderWithSession(localClient(undefined, { moderationEnabled: true }), routes, `/threads/${ROOT}`, MODERATION_CONFIG);
    const root = await screen.findByTestId("thread-root");
    await user.click(within(root).getByRole("button", { name: /^Report post by / }));
    expect((await within(root).findByTestId("report-signin")).textContent).toContain("Enter the BBS to report a post.");
  });
});
