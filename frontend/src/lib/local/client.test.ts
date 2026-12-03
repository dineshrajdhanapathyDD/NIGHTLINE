import { describe, expect, it } from "vitest";
import { createMutationIntent } from "../api/client";
import { ApiError } from "../api/errors";
import {
  parseBoardsResponse,
  parsePostResponse,
  parseSearchResponse,
  parseSessionResponse,
  parseSysopResponse,
  parseSystemStatus,
} from "../api/schemas";
import { createLocalApiClient } from "./client";
import { createMemoryStorage } from "./repository";

const NOW = Date.parse("2025-04-01T12:00:00.000Z");

function client() {
  return createLocalApiClient({ storage: createMemoryStorage(), now: () => NOW });
}

describe("local ApiClient adapter", () => {
  it("returns the same public shapes as the HTTP client", async () => {
    const api = client();
    const session = await api.createSession({ handle: "LocalUser", accountType: "guest" });
    expect(parseSessionResponse(session)).toEqual(session);
    expect(parseBoardsResponse(await api.listBoards())).toBeDefined();
    expect(parseSearchResponse(await api.search({ q: "serverless" }))).toBeDefined();
    const sysop = await api.askSysop({ question: "Find discussions about serverless" });
    expect(parseSysopResponse(sysop).mode).toBe("fallback");
    const status = parseSystemStatus(await api.getSystemStatus());
    expect(status).toMatchObject({ sessionHandle: "LocalUser", backend: { status: "local" }, unavailable: [] });
  });

  it("requires a session to post and replays a retried intent", async () => {
    const api = client();
    const input = { boardId: "CLOUD_LAB" as const, title: "Local note", content: "Saved locally." };
    await expect(api.createRootPost(input)).rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
    await api.createSession({ handle: "LocalUser", accountType: "guest" });
    const intent = createMutationIntent();
    const first = parsePostResponse(await api.createRootPost(input, { intent }));
    const retry = await api.createRootPost(input, { intent });
    expect(retry).toEqual(first);
    expect((await api.listBoardPosts("CLOUD_LAB")).posts.filter((p) => p.title === "Local note")).toHaveLength(1);
    await expect(api.createReply(first.post.postId, { content: "x" }, { intent })).rejects.toBeInstanceOf(TypeError);
  });

  it("rejects demo access and aborted requests", async () => {
    const api = client();
    await expect(api.createSession({ handle: "LocalUser", accountType: "demo" })).rejects.toMatchObject({
      code: "DEMO_ACCESS_DENIED",
    });
    const controller = new AbortController();
    controller.abort();
    await expect(api.listBoards({ signal: controller.signal })).rejects.toBeInstanceOf(ApiError);
  });
});
