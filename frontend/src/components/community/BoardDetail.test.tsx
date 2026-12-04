// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../lib/api/client";
import { isNewActivity, newestTimestamp } from "./activity";
import { BoardDetail } from "./BoardDetail";
import { formatUtcTimestamp } from "./Timestamp";
import { localClient, renderRoutes, sample, serverError } from "./testing";

afterEach(cleanup);

function routes(pageSize?: number) {
  return [{ path: "/boards/:boardId", element: <BoardDetail pageSize={pageSize} /> }];
}

describe("BoardDetail", () => {
  it("shows description, verified counts, and recent roots with handle and UTC timestamp", async () => {
    const client = localClient();
    const { board } = await client.getBoard("TECH_TALK");
    const { posts } = await client.listBoardPosts("TECH_TALK");
    renderRoutes(client, routes(), "/boards/TECH_TALK");

    expect(await screen.findByRole("heading", { level: 1, name: board.name })).toBeTruthy();
    expect(screen.getByText(board.description)).toBeTruthy();
    const stats = screen.getByTestId("board-stats-TECH_TALK");
    expect(stats.textContent).toContain(`Topics${board.threadCount}`);
    expect(stats.textContent).toContain(`Messages${board.messageCount}`);

    const items = screen.getAllByTestId("board-post");
    expect(items.map((li) => within(li).getByRole("link").textContent)).toEqual(posts.map((p) => p.title));
    posts.forEach((post, index) => {
      const item = items[index]!;
      expect(within(item).getByRole("link").getAttribute("href")).toBe(`/threads/${post.postId}`);
      expect(item.textContent).toContain(post.handle);
      const time = item.querySelector("time");
      expect(time?.getAttribute("datetime")).toBe(post.createdAt);
      expect(time?.textContent).toBe(formatUtcTimestamp(post.createdAt));
    });
    expect(screen.queryByRole("button", { name: "Load more discussions" })).toBeNull();
  });

  it("shows the board tag and marks NEW only for posts within 24 h of the newest post on the page", async () => {
    const client = localClient();
    const { posts } = await client.listBoardPosts("TECH_TALK");
    renderRoutes(client, routes(), "/boards/TECH_TALK");
    await screen.findByRole("heading", { level: 1, name: "Tech Talk" });
    expect(screen.getAllByTestId("board-tag")[0]?.textContent).toBe("[TECH_TALK]");
    const reference = newestTimestamp(posts.map((p) => p.createdAt));
    screen.getAllByTestId("board-post").forEach((item, index) => {
      const expected = isNewActivity(posts[index]!.createdAt, reference);
      expect(within(item).queryByTestId("new-tag") !== null).toBe(expected);
    });
  });

  it("loads more root discussions with the page cursor", async () => {
    const client = localClient();
    const { posts } = await client.listBoardPosts("CLOUD_LAB");
    const listBoardPosts = vi.spyOn(client, "listBoardPosts");
    const { user } = renderRoutes(client, routes(2), "/boards/CLOUD_LAB");

    await waitFor(() => expect(screen.getAllByTestId("board-post")).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "Load more discussions" }));
    await waitFor(() => expect(screen.getAllByTestId("board-post")).toHaveLength(posts.length));
    expect(screen.getAllByTestId("board-post").map((li) => within(li).getByRole("link").textContent)).toEqual(
      posts.map((p) => p.title),
    );
    expect(listBoardPosts.mock.calls[1]?.[1]?.cursor).toEqual(expect.any(String));
    expect(screen.queryByRole("button", { name: "Load more discussions" })).toBeNull();
  });

  it("shows an accurate empty state with a working compose link", async () => {
    const data = sample();
    const client = localClient({ ...data, posts: data.posts.filter((p) => p.boardId !== "RETRO_CORNER") });
    const { router, user } = renderRoutes(client, routes(), "/boards/RETRO_CORNER");

    const empty = await screen.findByTestId("board-empty");
    expect(empty.textContent).toContain("No discussions have been posted on this board yet.");
    const stats = screen.getByTestId("board-stats-RETRO_CORNER");
    expect(stats.textContent).toContain("Topics0");
    expect(stats.textContent).toContain("No activity yet");
    const compose = within(empty).getByRole("link", { name: "Be the first to post" });
    expect(compose.getAttribute("href")).toBe("/compose/RETRO_CORNER");
    await user.click(compose);
    expect(router.state.location.pathname).toBe("/compose/RETRO_CORNER");
  });

  it("shows the Safe_Error with request ID and retries", async () => {
    const real = localClient();
    const getBoard = vi.fn<ApiClient["getBoard"]>().mockRejectedValueOnce(serverError()).mockImplementation(real.getBoard);
    const { user } = renderRoutes({ ...real, getBoard }, routes(), "/boards/TECH_TALK");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Request ID: req-test-0001");
    await user.click(within(alert).getByRole("button", { name: "Retry loading board" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Tech Talk" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports an unknown board without calling the client", async () => {
    const client = localClient();
    const getBoard = vi.spyOn(client, "getBoard");
    renderRoutes(client, routes(), "/boards/NOPE");
    expect(await screen.findByRole("heading", { level: 1, name: "Board not found" })).toBeTruthy();
    expect(getBoard).not.toHaveBeenCalled();
  });
});
