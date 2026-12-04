// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRoutes } from "../../app/routes";
import type { ApiClient } from "../../lib/api/client";
import type { SearchResponse, SearchResult } from "../../lib/api/schemas";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { TerminalProvider } from "../../lib/state/terminal";
import { BOUNDED_NOTICE, resultHref, SearchView, validateSearch } from "./SearchView";
import { LOCAL_CONFIG, localClient, renderRoutes, serverError } from "./testing";

afterEach(cleanup);

const routes = [{ path: "/search", element: <SearchView /> }];

const ROOT_ID = "11111111-1111-4111-8111-111111111111";
const REPLY_ID = "22222222-2222-4222-8222-222222222222";

const root: SearchResult = {
  postId: ROOT_ID,
  boardId: "CLOUD_LAB",
  threadId: ROOT_ID,
  handle: "LambdaLou",
  title: "Cold starts",
  excerpt: "Root excerpt",
  createdAt: "2025-03-03T14:05:22.700Z",
};
const reply: SearchResult = {
  postId: REPLY_ID,
  boardId: "CLOUD_LAB",
  threadId: ROOT_ID,
  handle: "ByteMason",
  title: null,
  excerpt: 'Reply in "Cold starts": try lazy imports',
  createdAt: "2025-03-04T01:02:03.000Z",
};

function response(results: SearchResult[], meta: Partial<SearchResponse["search"]> = {}, cursor: string | null = null): SearchResponse {
  return {
    results,
    page: { hasMore: cursor !== null, nextCursor: cursor },
    search: { partial: false, truncated: false, reason: null, ...meta },
  };
}

function withSearch(search: ApiClient["search"]): ApiClient {
  return { ...localClient(), search };
}

describe("validateSearch", () => {
  it("accepts 2-100 code points after trimming and a listed board", () => {
    expect(validateSearch("  ab ", "")).toEqual({ query: { q: "ab" } });
    expect(validateSearch("x".repeat(100), "TECH_TALK")).toEqual({ query: { q: "x".repeat(100), boardId: "TECH_TALK" } });
    expect(validateSearch("a", "")).toHaveProperty("errors.keyword");
    expect(validateSearch("x".repeat(101), "")).toHaveProperty("errors.keyword");
    expect(validateSearch("ok", "NOPE")).toHaveProperty("errors.boardId");
  });

  it("links roots to the thread and replies to their anchor in the thread", () => {
    expect(resultHref(root)).toBe(`/threads/${ROOT_ID}`);
    expect(resultHref(reply)).toBe(`/threads/${ROOT_ID}#post-${REPLY_ID}`);
  });
});

describe("SearchView", () => {
  it("shows local results with handle, board, timestamp, excerpt, and thread links", async () => {
    const client = localClient();
    const expected = await client.search({ q: "serverless" });
    expect(expected.results.length).toBeGreaterThan(0);
    renderRoutes(client, routes, "/search?q=serverless");

    const list = await screen.findByRole("list", { name: "Search results" });
    const items = within(list).getAllByTestId("search-result");
    expect(items).toHaveLength(expected.results.length);
    expected.results.forEach((result, i) => {
      const item = items[i]!;
      expect(item.textContent).toContain(result.handle);
      expect(item.textContent).toContain(result.boardId);
      expect(item.textContent).toContain(result.excerpt);
      expect(item.querySelector("time")?.getAttribute("datetime")).toBe(result.createdAt);
      expect(within(item).getByRole("link").getAttribute("href")).toBe(resultHref(result));
    });
    expect((screen.getByLabelText("Keyword") as HTMLInputElement).value).toBe("serverless");
  });

  it("shows an ASCII progress bar while searching and board tags on results", async () => {
    let resolve: (value: SearchResponse) => void = () => {};
    const search = vi.fn<ApiClient["search"]>(() => new Promise((r) => (resolve = r)));
    renderRoutes(withSearch(search), routes, "/search?q=cold");
    const loading = await screen.findByTestId("search-loading");
    expect(loading.getAttribute("role")).toBe("status");
    expect(within(loading).getByRole("progressbar", { name: "Searching posts" })).toBeTruthy();
    await act(async () => resolve(response([root, reply])));
    expect(screen.queryByRole("progressbar")).toBeNull();
    const items = screen.getAllByTestId("search-result");
    expect(within(items[0]!).getByTestId("board-tag").textContent).toBe("[CLOUD_LAB]");
    expect(items[1]!.textContent).toContain(reply.excerpt);
  });

  it("discloses partial or truncated results with the reason and no total count", async () => {
    const search = vi.fn<ApiClient["search"]>().mockResolvedValue(
      response([root, reply], { partial: true, truncated: true, reason: "MULTIPLE_SEARCH_BOUNDS_REACHED" }),
    );
    renderRoutes(withSearch(search), routes, "/search?q=cold&boardId=CLOUD_LAB");

    const notice = await screen.findByTestId("search-bounded");
    expect(notice.textContent).toContain(BOUNDED_NOTICE);
    expect(notice.textContent).toContain("both the work limit and the result limit were reached");
    expect(screen.getByTestId("search-shown").textContent).not.toMatch(/total|of \d+/i);
    expect(screen.getByRole("link", { name: "Cold starts" }).getAttribute("href")).toBe(`/threads/${ROOT_ID}`);
    expect(screen.getByRole("link", { name: "Reply in discussion" }).getAttribute("href")).toBe(
      `/threads/${ROOT_ID}#post-${REPLY_ID}`,
    );
    expect(search).toHaveBeenCalledWith({ q: "cold", boardId: "CLOUD_LAB" }, expect.anything());
  });

  it("names the keyword and board filter when nothing matches, notes bounded coverage, and links back", async () => {
    const search = vi.fn<ApiClient["search"]>().mockResolvedValue(response([], { partial: true, reason: "WORK_BOUND_REACHED" }));
    renderRoutes(withSearch(search), routes, "/search?q=zebra&boardId=TECH_TALK");

    const empty = await screen.findByTestId("search-empty");
    expect(empty.textContent).toContain('"zebra"');
    expect(empty.textContent).toContain("TECH_TALK");
    expect(empty.textContent).toContain("Search coverage was bounded");
    expect(screen.getByTestId("search-bounded").textContent).toContain(BOUNDED_NOTICE);
    expect(screen.getByRole("link", { name: "Back to boards" }).getAttribute("href")).toBe("/boards");
  });

  it("shows a plain no-match message for the real local client without a bounded notice", async () => {
    renderRoutes(localClient(), routes, "/search?q=zzqqxx");
    const empty = await screen.findByTestId("search-empty");
    expect(empty.textContent).toContain('"zzqqxx" in All boards');
    expect(empty.textContent).not.toContain("bounded");
    expect(screen.queryByTestId("search-bounded")).toBeNull();
  });

  it("validates the keyword without searching, then submits keyword and board filter to the URL", async () => {
    const search = vi.fn<ApiClient["search"]>().mockResolvedValue(response([root]));
    const { router, user } = renderRoutes(withSearch(search), routes, "/search");
    expect(screen.getByTestId("search-idle")).toBeTruthy();

    const keyword = screen.getByLabelText("Keyword");
    await user.type(keyword, "a");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(keyword.getAttribute("aria-invalid")).toBe("true");
    const describedBy = keyword.getAttribute("aria-describedby") ?? "";
    expect(describedBy.split(" ").map((id) => document.getElementById(id)?.textContent).join(" ")).toContain(
      "Enter a keyword of 2-100 characters.",
    );
    expect(search).not.toHaveBeenCalled();

    await user.type(keyword, "ws lambda");
    await user.selectOptions(screen.getByLabelText("Board filter"), "CLOUD_LAB");
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(router.state.location.search).toBe("?q=aws+lambda&boardId=CLOUD_LAB");
    expect(await screen.findByRole("link", { name: "Cold starts" })).toBeTruthy();
    expect(search).toHaveBeenCalledWith({ q: "aws lambda", boardId: "CLOUD_LAB" }, expect.anything());
  });

  it("loads more results through the cursor", async () => {
    const search = vi
      .fn<ApiClient["search"]>()
      .mockResolvedValueOnce(response([root], {}, "cursor-1"))
      .mockResolvedValueOnce(response([reply], { truncated: true, reason: "RESULT_BOUND_REACHED" }));
    const { user } = renderRoutes(withSearch(search), routes, "/search?q=cold");

    await user.click(await screen.findByRole("button", { name: "Load more results" }));
    expect(await screen.findByRole("link", { name: "Reply in discussion" })).toBeTruthy();
    expect(screen.getAllByTestId("search-result")).toHaveLength(2);
    expect(search).toHaveBeenLastCalledWith({ q: "cold", cursor: "cursor-1" }, expect.anything());
    expect(screen.queryByRole("button", { name: "Load more results" })).toBeNull();
    expect(screen.getByTestId("search-bounded").textContent).toContain("more posts matched than a bounded search keeps");
  });

  it("shows the Safe_Error with request ID and recovers on retry", async () => {
    const search = vi.fn<ApiClient["search"]>().mockRejectedValueOnce(serverError()).mockResolvedValue(response([root]));
    const { user } = renderRoutes(withSearch(search), routes, "/search?q=cold");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Request ID: req-test-0001");
    await user.click(within(alert).getByRole("button", { name: "Retry search" }));
    expect(await screen.findByRole("link", { name: "Cold starts" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is wired at /search in the app route table", async () => {
    const router = createMemoryRouter(buildRoutes(LOCAL_CONFIG), { initialEntries: ["/search?q=serverless"] });
    render(
      <FeatureProvider config={LOCAL_CONFIG} client={localClient()}>
        <SessionProvider>
          <TerminalProvider storage={{ getItem: () => null, setItem: () => {} }}>
            <RouterProvider router={router} />
          </TerminalProvider>
        </SessionProvider>
      </FeatureProvider>,
    );
    expect(await screen.findByRole("list", { name: "Search results" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getByRole("link", { name: "Search" }).getAttribute("data-command")).toBe("SEARCH");
  });
});
