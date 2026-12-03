// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../lib/api/client";
import { MODERATION_CONFIG, localClient, renderWithSession, sample, serverError } from "../community/testing";
import { formatUtcTimestamp } from "../community/Timestamp";
import { LOCAL_MODERATION_NOTE, MODERATOR_REQUIRED, ModerationQueue } from "./ModerationQueue";
import { ADVISORY_LABEL, BADGE_CLASSES, USER_REPORT_LABEL } from "./ReportBadges";
import { OTHER, REASON, ROOT, moderatorHarness } from "./testing";

afterEach(cleanup);

function routes(pageSize?: number) {
  return [{ path: "/moderation", element: <ModerationQueue pageSize={pageSize} /> }];
}

describe("ModerationQueue access", () => {
  it("shows 'moderator session required' to a guest and never requests report data", async () => {
    const real = localClient(undefined, { moderationEnabled: true });
    await real.createSession({ handle: "NightOwl", accountType: "guest" });
    const listReports = vi.fn<ApiClient["listReports"]>();
    renderWithSession({ ...real, listReports }, routes(), "/moderation", MODERATION_CONFIG);

    const panel = await screen.findByTestId("moderation-forbidden");
    expect(panel.textContent).toContain(MODERATOR_REQUIRED);
    expect(screen.getByTestId("moderation-local-note").textContent).toBe(LOCAL_MODERATION_NOTE);
    expect(screen.queryByTestId("report-item")).toBeNull();
    expect(listReports).not.toHaveBeenCalled();
  });

  it("offers entry to an anonymous visitor", async () => {
    renderWithSession(localClient(undefined, { moderationEnabled: true }), routes(), "/moderation", MODERATION_CONFIG);
    expect((await screen.findByTestId("moderation-forbidden")).textContent).toContain(MODERATOR_REQUIRED);
    expect(screen.getByRole("link", { name: "Enter the BBS" }).getAttribute("href")).toBe("/enter");
  });
});

describe("ModerationQueue for a moderator", () => {
  it("shows post content, board, author, reason, time, states, and a root-thread link without reporter identity", async () => {
    const h = moderatorHarness();
    const reply = sample().posts.find((p) => p.threadId === ROOT && p.postId !== ROOT)!;
    h.report("SecretReporter", reply.postId);
    renderWithSession(h.client, routes(), "/moderation", MODERATION_CONFIG);

    const item = await screen.findByTestId("report-item");
    const [queued] = h.reports.list({ reporter: "m", role: "moderator" }).reports;
    expect(item.textContent).toContain(reply.content);
    expect(item.textContent).toContain(reply.boardId);
    expect(item.textContent).toContain(reply.handle);
    expect(within(item).getByTestId("report-reason").textContent).toBe(REASON);
    expect(item.querySelector("time")?.textContent).toBe(formatUtcTimestamp(queued!.createdAt));
    expect(within(item).getByText(USER_REPORT_LABEL)).toBeTruthy();
    expect(within(item).getByText("Open")).toBeTruthy();
    expect(within(item).getByRole("link", { name: "Open root thread" }).getAttribute("href")).toBe(`/threads/${ROOT}`);
    expect(document.body.textContent).not.toContain("SecretReporter");
  });

  it("styles User report, AI recommendation, Open, and Reviewed distinctly", async () => {
    renderWithSession(moderatorHarness().client, routes(), "/moderation", MODERATION_CONFIG);
    await screen.findByTestId("moderation-empty");
    const badges = ["user-report", "ai-recommendation", "status-open", "status-reviewed"].map(
      (name) => document.querySelector(`[data-badge="${name}"]`)!,
    );
    expect(badges.map((b) => b.textContent)).toEqual([USER_REPORT_LABEL, ADVISORY_LABEL, "Open", "Reviewed"]);
    expect(new Set(badges.map((b) => b.className)).size).toBe(4);
    expect(new Set(Object.values(BADGE_CLASSES)).size).toBe(4);
  });

  it("marks a report reviewed after confirmation, sending the current version", async () => {
    const h = moderatorHarness();
    const reportId = h.report("Reporter1", ROOT);
    const reviewReport = vi.fn(h.client.reviewReport);
    const { user } = renderWithSession({ ...h.client, reviewReport }, routes(), "/moderation", MODERATION_CONFIG);

    const item = await screen.findByTestId("report-item");
    await user.click(within(item).getByRole("button", { name: "Mark reviewed" }));
    expect(reviewReport).not.toHaveBeenCalled();
    await user.click(within(item).getByRole("button", { name: "Confirm mark reviewed" }));
    expect((await within(item).findByTestId("review-success")).textContent).toContain("marked reviewed");
    expect(reviewReport).toHaveBeenCalledWith(reportId, { version: 1 });
    expect(within(item).getByText("Reviewed")).toBeTruthy();
    expect(within(item).queryByRole("button", { name: "Mark reviewed" })).toBeNull();
  });

  it("explains a 409 conflict and reloads the queue with the current state", async () => {
    const h = moderatorHarness();
    const first = h.report("Reporter1", ROOT);
    h.report("Reporter2", OTHER);
    const { user } = renderWithSession(h.client, routes(), "/moderation", MODERATION_CONFIG);

    await waitFor(() => expect(screen.getAllByTestId("report-item")).toHaveLength(2));
    h.reports.review({ reporter: "other-mod", role: "moderator" }, first, { status: "reviewed", version: 1 });
    const item = screen.getAllByTestId("report-item")[0]!;
    await user.click(within(item).getByRole("button", { name: "Mark reviewed" }));
    await user.click(within(item).getByRole("button", { name: "Confirm mark reviewed" }));

    const conflict = await screen.findByTestId("review-conflict");
    expect(within(conflict).getByRole("alert").textContent).toContain("This report changed");
    expect(conflict.textContent).toContain(first);
    await waitFor(() => expect(screen.getAllByTestId("report-item")).toHaveLength(1));
    expect(screen.getByTestId("report-item").textContent).not.toContain(first);
  });

  it("filters by status, loads more by cursor, and retries a failed load", async () => {
    const h = moderatorHarness();
    h.report("Reporter1", ROOT);
    h.report("Reporter2", OTHER);
    const reviewedId = h.report("Reporter3", ROOT);
    h.reports.review({ reporter: "m", role: "moderator" }, reviewedId, { status: "reviewed", version: 1 });
    const listReports = vi
      .fn<ApiClient["listReports"]>()
      .mockRejectedValueOnce(serverError())
      .mockImplementation(h.client.listReports);
    const { user } = renderWithSession({ ...h.client, listReports }, routes(1), "/moderation", MODERATION_CONFIG);

    const alert = await screen.findByRole("alert");
    await user.click(within(alert).getByRole("button", { name: "Retry loading reports" }));
    await waitFor(() => expect(screen.getAllByTestId("report-item")).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Load more reports" }));
    await waitFor(() => expect(screen.getAllByTestId("report-item")).toHaveLength(2));
    expect(listReports.mock.calls.at(-1)?.[0]).toMatchObject({ status: "open", cursor: expect.any(String), limit: 1 });
    expect(screen.queryByRole("button", { name: "Load more reports" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Reviewed reports" }));
    await waitFor(() => expect(screen.getAllByTestId("report-item")).toHaveLength(1));
    const item = screen.getByTestId("report-item");
    expect(within(item).getByText("Reviewed")).toBeTruthy();
    expect(item.textContent).toContain("Reviewed at");
    expect(screen.getByRole("button", { name: "Reviewed reports" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("shows an accurate empty state with a working next action", async () => {
    const { user } = renderWithSession(moderatorHarness().client, routes(), "/moderation", MODERATION_CONFIG);
    expect((await screen.findByTestId("moderation-empty")).textContent).toBe("No open reports.");
    await user.click(screen.getByRole("button", { name: "Show reviewed reports" }));
    expect((await screen.findByTestId("moderation-empty")).textContent).toBe("No reviewed reports.");
  });
});
