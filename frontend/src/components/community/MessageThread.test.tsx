// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../lib/api/client";
import type { ThreadResponse } from "../../lib/api/schemas";
import { isNewActivity, newestTimestamp } from "./activity";
import { MessageThread } from "./MessageThread";
import { formatUtcTimestamp } from "./Timestamp";
import { deferred, localClient, renderRoutes, sample, serverError } from "./testing";

afterEach(cleanup);

const THREAD = "5eed0000-0000-4000-8000-000000000023"; // root with three replies
const OTHER = "5eed0000-0000-4000-8000-000000000001";

function routes(pageSize?: number) {
  return [{ path: "/threads/:threadId", element: <MessageThread pageSize={pageSize} /> }];
}

describe("MessageThread", () => {
  it("shows the root then replies in order with handles, UTC timestamps, and a reply link", async () => {
    const client = localClient();
    const { post, replies } = await client.getThread(THREAD);
    renderRoutes(client, routes(), `/threads/${THREAD}`);

    expect(await screen.findByRole("heading", { level: 1, name: post.title! })).toBeTruthy();
    const root = screen.getByTestId("thread-root");
    expect(root.textContent).toContain(post.handle);
    expect(root.textContent).toContain(post.content);
    expect(root.querySelector("time")?.getAttribute("datetime")).toBe(post.createdAt);
    expect(root.querySelector("time")?.textContent).toBe(formatUtcTimestamp(post.createdAt));

    const items = screen.getAllByTestId("thread-reply");
    expect(items).toHaveLength(replies.length);
    replies.forEach((reply, index) => {
      expect(items[index]!.textContent).toContain(reply.content);
      expect(items[index]!.textContent).toContain(reply.handle);
      expect(items[index]!.querySelector("time")?.getAttribute("datetime")).toBe(reply.createdAt);
    });
    expect(screen.getByRole("link", { name: "Reply to this thread" }).getAttribute("href")).toBe(`/threads/${THREAD}/reply`);
  });

  it("draws replies one level under the root with connectors and anchors, and NEW from real timestamps", async () => {
    const client = localClient();
    const { post, replies } = await client.getThread(THREAD);
    renderRoutes(client, routes(), `/threads/${THREAD}`);
    const root = await screen.findByTestId("thread-root");
    expect(within(root).getByTestId("board-tag").textContent).toBe(`[${post.boardId}]`);
    const reference = newestTimestamp([post.createdAt, ...replies.map((r) => r.createdAt)]);
    expect(within(root).queryByTestId("new-tag") !== null).toBe(isNewActivity(post.createdAt, reference));
    screen.getAllByTestId("thread-reply").forEach((item, index) => {
      const reply = replies[index]!;
      expect(item.id).toBe(`post-${reply.postId}`);
      const connector = item.firstElementChild;
      expect(connector?.textContent).toBe("└─");
      expect(connector?.getAttribute("aria-hidden")).toBe("true");
      expect(within(item).queryByTestId("new-tag") !== null).toBe(isNewActivity(reply.createdAt, reference));
    });
  });

  it("renders no report control when moderation is disabled", async () => {
    renderRoutes(localClient(), routes(), `/threads/${THREAD}`);
    await screen.findByTestId("thread-root");
    expect(screen.queryByRole("button", { name: /Report post/ })).toBeNull();
  });

  it("loads more replies with the cursor, and retries a failed page", async () => {
    const real = localClient();
    const { replies } = await real.getThread(THREAD);
    const getThread = vi
      .fn<ApiClient["getThread"]>()
      .mockImplementationOnce(real.getThread)
      .mockRejectedValueOnce(serverError())
      .mockImplementation(real.getThread);
    const { user } = renderRoutes({ ...real, getThread }, routes(2), `/threads/${THREAD}`);

    await waitFor(() => expect(screen.getAllByTestId("thread-reply")).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "Load more replies" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Request ID: req-test-0001");
    expect(screen.getAllByTestId("thread-reply")).toHaveLength(2);

    await user.click(within(alert).getByRole("button", { name: "Retry loading more" }));
    await waitFor(() => expect(screen.getAllByTestId("thread-reply")).toHaveLength(replies.length));
    expect(screen.getAllByTestId("thread-reply").map((li) => li.textContent)).toEqual(
      replies.map((r) => expect.stringContaining(r.content) as unknown as string),
    );
    expect(getThread.mock.calls[1]?.[1]?.cursor).toEqual(expect.any(String));
    expect(screen.queryByRole("button", { name: "Load more replies" })).toBeNull();
  });

  it("redirects a reply ID to its root thread after ROOT_POST_REQUIRED", async () => {
    const reply = sample().posts.find((p) => p.threadId === THREAD && p.postId !== THREAD)!;
    const { router } = renderRoutes(localClient(), routes(), `/threads/${reply.postId}`);

    await waitFor(() => expect(router.state.location.pathname).toBe(`/threads/${THREAD}`));
    expect(await screen.findByTestId("thread-root")).toBeTruthy();
    expect(screen.getByTestId("root-redirect-notice").textContent).toContain("root discussion");
  });

  it("shows the Safe_Error with request ID and retries the thread", async () => {
    const real = localClient();
    const getThread = vi.fn<ApiClient["getThread"]>().mockRejectedValueOnce(serverError()).mockImplementation(real.getThread);
    const { user } = renderRoutes({ ...real, getThread }, routes(), `/threads/${THREAD}`);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("temporarily unavailable");
    await user.click(within(alert).getByRole("button", { name: "Retry loading thread" }));
    expect(await screen.findByTestId("thread-root")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores a stale response after navigating to another thread", async () => {
    const real = localClient();
    const slow = deferred<ThreadResponse>();
    const staleData = await real.getThread(THREAD);
    const getThread = vi.fn<ApiClient["getThread"]>((id, page, options) =>
      id === THREAD ? slow.promise : real.getThread(id, page, options),
    );
    const { router } = renderRoutes({ ...real, getThread }, routes(), `/threads/${THREAD}`);
    const fresh = await real.getThread(OTHER);

    await act(() => router.navigate(`/threads/${OTHER}`));
    expect(await screen.findByRole("heading", { level: 1, name: fresh.post.title! })).toBeTruthy();
    await act(async () => slow.resolve(staleData));
    expect(screen.getByRole("heading", { level: 1, name: fresh.post.title! })).toBeTruthy();
    expect(screen.queryByText(staleData.post.content)).toBeNull();
  });

  it("renders community text as text, not markup", async () => {
    const client = localClient();
    await client.createSession({ handle: "NightOwl", accountType: "guest" });
    const markup = '<img src="x" onerror="alert(1)"> <b>bold</b>';
    const { post } = await client.createRootPost({ boardId: "COMMUNITY", title: "<script>t</script>", content: markup });
    renderRoutes(client, routes(), `/threads/${post.postId}`);

    const root = await screen.findByTestId("thread-root");
    expect(root.textContent).toContain(markup);
    expect(root.querySelector("img, b, script")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("<script>t</script>");
  });
});
