// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRoutes } from "../../app/routes";
import type { ApiClient } from "../../lib/api/client";
import type { BoardsResponse } from "../../lib/api/schemas";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { TerminalProvider } from "../../lib/state/terminal";
import { isNewActivity, newestTimestamp } from "./activity";
import { BoardList } from "./BoardList";
import { formatUtcTimestamp } from "./Timestamp";
import { LOCAL_CONFIG, localClient, renderRoutes, serverError } from "./testing";

afterEach(cleanup);

const routes = [{ path: "/boards", element: <BoardList /> }];

describe("formatUtcTimestamp", () => {
  it("renders YYYY-MM-DD HH:mm:ss UTC regardless of fractional seconds", () => {
    expect(formatUtcTimestamp("2025-03-01T04:05:06.789Z")).toBe("2025-03-01 04:05:06 UTC");
    expect(formatUtcTimestamp("2025-12-31T23:59:59Z")).toBe("2025-12-31 23:59:59 UTC");
  });
});

describe("BoardList", () => {
  it("shows every board's verified metadata from the local sample client", async () => {
    const client = localClient();
    const { boards } = await client.listBoards();
    renderRoutes(client, routes, "/boards");

    const list = await screen.findByRole("list", { name: "Board list" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(boards.length);
    for (const board of boards) {
      const card = screen.getByRole("article", { name: board.name });
      expect(within(card).getByRole("link", { name: board.name }).getAttribute("href")).toBe(`/boards/${board.boardId}`);
      expect(card.textContent).toContain(board.description);
      const stats = within(card).getByTestId(`board-stats-${board.boardId}`);
      expect(stats.textContent).toContain(`Topics${board.threadCount}`);
      expect(stats.textContent).toContain(`Messages${board.messageCount}`);
      const time = stats.querySelector("time");
      expect(time?.getAttribute("datetime")).toBe(board.latestActivityAt);
      expect(time?.textContent).toBe(formatUtcTimestamp(board.latestActivityAt!));
      expect(time?.textContent).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
    }
  });

  it("tags each card with its board ID and shows NEW only for activity within 24 h of the newest board", async () => {
    const client = localClient();
    const { boards } = await client.listBoards();
    renderRoutes(client, routes, "/boards");
    await screen.findByRole("list", { name: "Board list" });
    const reference = newestTimestamp(boards.map((b) => b.latestActivityAt));
    for (const board of boards) {
      const card = screen.getByRole("article", { name: board.name });
      expect(within(card).getByTestId("board-tag").textContent).toBe(`[${board.boardId}]`);
      const expected = isNewActivity(board.latestActivityAt, reference);
      expect(within(card).queryByTestId("new-tag") !== null).toBe(expected);
    }
    expect(screen.getAllByTestId("new-tag").length).toBeGreaterThan(0);
  });

  it("shows no NEW tag when no board has a verified activity time", async () => {
    const real = localClient();
    const { boards } = await real.listBoards();
    const response: BoardsResponse = {
      boards: boards.map((b) => ({ ...b, latestActivityAt: null })),
      unavailable: ["latestActivityAt"],
    };
    renderRoutes({ ...real, listBoards: () => Promise.resolve(response) }, routes, "/boards");
    await screen.findByRole("list", { name: "Board list" });
    expect(screen.queryByTestId("new-tag")).toBeNull();
  });

  it("shows UNAVAILABLE for null metrics and never 0", async () => {
    const real = localClient();
    const { boards } = await real.listBoards();
    const response: BoardsResponse = {
      boards: [{ ...boards[0]!, threadCount: null, messageCount: null, latestActivityAt: null }],
      unavailable: ["threadCount", "messageCount", "latestActivityAt"],
    };
    const client: ApiClient = { ...real, listBoards: () => Promise.resolve(response) };
    renderRoutes(client, routes, "/boards");

    const stats = await screen.findByTestId(`board-stats-${boards[0]!.boardId}`);
    expect(within(stats).getAllByText("UNAVAILABLE")).toHaveLength(3);
    expect(stats.textContent).not.toMatch(/\b0\b/);
    expect(screen.getByTestId("boards-unavailable").textContent).toContain("UNAVAILABLE");
  });

  it("shows the Safe_Error message and request ID, then recovers on retry", async () => {
    const real = localClient();
    const listBoards = vi.fn<ApiClient["listBoards"]>().mockRejectedValueOnce(serverError()).mockImplementation(real.listBoards);
    const { user } = renderRoutes({ ...real, listBoards }, routes, "/boards");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("temporarily unavailable");
    expect(alert.textContent).toContain("Request ID: req-test-0001");
    await user.click(within(alert).getByRole("button", { name: "Retry loading boards" }));
    expect(await screen.findByRole("list", { name: "Board list" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listBoards).toHaveBeenCalledTimes(2);
  });

  it("is wired at /boards in the app route table", async () => {
    const router = createMemoryRouter(buildRoutes(LOCAL_CONFIG), { initialEntries: ["/boards"] });
    render(
      <FeatureProvider config={LOCAL_CONFIG} client={localClient()}>
        <SessionProvider>
          <TerminalProvider storage={{ getItem: () => null, setItem: () => {} }}>
            <RouterProvider router={router} />
          </TerminalProvider>
        </SessionProvider>
      </FeatureProvider>,
    );
    expect(await screen.findByRole("article", { name: "Tech Talk" })).toBeTruthy();
  });
});
