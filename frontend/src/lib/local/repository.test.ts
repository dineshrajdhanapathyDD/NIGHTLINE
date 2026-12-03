import { describe, expect, it } from "vitest";
import discussions from "../../../../sample-data/discussions.json";
import { ApiError } from "../api/errors";
import { parseBoardPostsResponse, parseBoardsResponse, parseThreadResponse, type Post } from "../api/schemas";
import {
  LOCAL_NAMESPACE,
  createLocalRepository,
  createMemoryStorage,
  loadSampleData,
  type LocalRepository,
} from "./repository";

const T0 = Date.parse("2025-04-01T12:00:00.000Z");
const ROOT_ID = "5eed0000-0000-4000-8000-000000000001";
const REPLY_ID = "5eed0000-0000-4000-8000-000000000002";

function fixedClock(start = T0): () => number {
  let tick = 0;
  return () => start + 1000 * tick++;
}

function repoWith(storage = createMemoryStorage()): LocalRepository {
  return createLocalRepository({ storage, now: fixedClock() });
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
  throw new Error("expected an ApiError");
}

const rawPosts = discussions.posts;

describe("sample data", () => {
  it("loads every fixture post as a public Post without the kind field", () => {
    const { posts, boards } = loadSampleData();
    expect(boards.map((b) => b.boardId)).toEqual(["TECH_TALK", "CLOUD_LAB", "AI_FRONTIER", "RETRO_CORNER", "COMMUNITY"]);
    expect(posts).toHaveLength(rawPosts.length);
    for (const post of posts) expect(Object.keys(post)).not.toContain("kind");
  });
});

describe("boards", () => {
  it("lists five boards with counts and latest activity from the data", () => {
    const response = repoWith().listBoards();
    expect(parseBoardsResponse(response)).toEqual(response);
    for (const board of response.boards) {
      const inBoard = rawPosts.filter((p) => p.boardId === board.boardId);
      expect(board.messageCount).toBe(inBoard.length);
      expect(board.threadCount).toBe(inBoard.filter((p) => p.kind === "root").length);
      expect(board.latestActivityAt).toBe(inBoard.map((p) => p.createdAt).sort().at(-1));
    }
    expect(response.unavailable).toEqual([]);
  });

  it("returns 404 for an unknown board", () => {
    expect(codeOf(() => repoWith().getBoard("NOPE"))).toBe("NOT_FOUND");
  });
});

describe("board roots and thread replies", () => {
  it("orders roots createdAt DESC, postId DESC and pages each root exactly once", () => {
    const repo = repoWith();
    const seen: Post[] = [];
    let cursor: string | undefined;
    do {
      const page = parseBoardPostsResponse(repo.listBoardPosts("CLOUD_LAB", { limit: 2, cursor }), "CLOUD_LAB");
      seen.push(...page.posts);
      cursor = page.page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    const expected = rawPosts
      .filter((p) => p.boardId === "CLOUD_LAB" && p.kind === "root")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((p) => p.postId);
    expect(seen.map((p) => p.postId)).toEqual(expected);
  });

  it("orders replies createdAt ASC, postId ASC", () => {
    const thread = parseThreadResponse(repoWith().getThread(ROOT_ID));
    const expected = rawPosts
      .filter((p) => p.threadId === ROOT_ID && p.kind === "reply")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((p) => p.postId);
    expect(thread.post.postId).toBe(ROOT_ID);
    expect(thread.replies.map((p) => p.postId)).toEqual(expected);
    expect(thread.page).toEqual({ hasMore: false, nextCursor: null });
  });

  it("enforces page limits and rejects foreign or malformed cursors", () => {
    const repo = repoWith();
    expect(codeOf(() => repo.listBoardPosts("TECH_TALK", { limit: 51 }))).toBe("VALIDATION_ERROR");
    expect(codeOf(() => repo.getThread(ROOT_ID, { limit: 101 }))).toBe("VALIDATION_ERROR");
    expect(repo.getThread(ROOT_ID, { limit: 100 }).replies.length).toBeGreaterThan(0);
    const cursor = repo.listBoardPosts("CLOUD_LAB", { limit: 1 }).page.nextCursor as string;
    expect(codeOf(() => repo.listBoardPosts("TECH_TALK", { cursor }))).toBe("INVALID_CURSOR");
    expect(codeOf(() => repo.getThread(ROOT_ID, { cursor }))).toBe("INVALID_CURSOR");
    expect(codeOf(() => repo.listBoardPosts("CLOUD_LAB", { cursor: "not!a*cursor" }))).toBe("INVALID_CURSOR");
  });

  it("rejects a reply ID where a root is required and names the root", () => {
    const repo = repoWith();
    try {
      repo.getThread(REPLY_ID);
      throw new Error("expected ROOT_POST_REQUIRED");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(400);
      expect((error as ApiError).code).toBe("ROOT_POST_REQUIRED");
      expect((error as ApiError).fields?.postId).toContain(ROOT_ID);
    }
    expect(codeOf(() => repo.getThread("5eed0000-0000-4000-8000-999999999999"))).toBe("NOT_FOUND");
    expect(codeOf(() => repo.getThread("bad id"))).toBe("VALIDATION_ERROR");
  });
});

describe("local posting", () => {
  it("creates roots and replies with backend invariants and persists them in the namespace", () => {
    const storage = createMemoryStorage({ "other:key": "keep" });
    const repo = repoWith(storage);
    const { post: root } = repo.createRootPost(
      { boardId: "RETRO_CORNER", title: "  Restoring a CRT  ", content: " Capacitors first. " },
      "LocalUser",
    );
    expect(root).toEqual({
      postId: "10ca1000-0000-4000-8000-000000000001",
      boardId: "RETRO_CORNER",
      threadId: "10ca1000-0000-4000-8000-000000000001",
      handle: "LocalUser",
      title: "Restoring a CRT",
      content: "Capacitors first.",
      createdAt: "2025-04-01T12:00:00.000Z",
      updatedAt: "2025-04-01T12:00:00.000Z",
      status: "active",
    });
    const { post: reply } = repo.createReply(root.postId, { content: "Discharge it safely." }, "LocalUser");
    expect(reply).toMatchObject({ boardId: "RETRO_CORNER", threadId: root.postId, title: null });

    expect(storage.keys()).toEqual([LOCAL_NAMESPACE, "other:key"]);
    const reloaded = repoWith(storage);
    expect(reloaded.listBoardPosts("RETRO_CORNER").posts[0]?.postId).toBe(root.postId);
    expect(reloaded.getThread(root.postId).replies.map((p) => p.postId)).toEqual([reply.postId]);
    const board = reloaded.getBoard("RETRO_CORNER").board;
    const seedCount = rawPosts.filter((p) => p.boardId === "RETRO_CORNER").length;
    expect(board.messageCount).toBe(seedCount + 2);
    expect(board.latestActivityAt).toBe(reply.createdAt);
  });

  it("rejects a reply to a reply without writing", () => {
    const storage = createMemoryStorage();
    const repo = repoWith(storage);
    expect(codeOf(() => repo.createReply(REPLY_ID, { content: "nested" }, "LocalUser"))).toBe("ROOT_POST_REQUIRED");
    expect(storage.getItem(LOCAL_NAMESPACE)).toBeNull();
  });

  it("validates title, content, board, and handle", () => {
    const repo = repoWith();
    expect(codeOf(() => repo.createRootPost({ boardId: "TECH_TALK", title: "ab", content: "x" }, "LocalUser"))).toBe(
      "VALIDATION_ERROR",
    );
    expect(
      codeOf(() => repo.createRootPost({ boardId: "TECH_TALK", title: "abc", content: "x".repeat(5001) }, "LocalUser")),
    ).toBe("VALIDATION_ERROR");
    expect(
      codeOf(() => repo.createRootPost({ boardId: "NOPE" as never, title: "abc", content: "x" }, "LocalUser")),
    ).toBe("VALIDATION_ERROR");
    expect(codeOf(() => repo.createReply(ROOT_ID, { content: "   " }, "LocalUser"))).toBe("VALIDATION_ERROR");
    expect(codeOf(() => repo.createReply(ROOT_ID, { content: "ok" }, "x"))).toBe("VALIDATION_ERROR");
  });

  it("ignores corrupt or wrong-version namespace data", () => {
    const corrupt = repoWith(createMemoryStorage({ [LOCAL_NAMESPACE]: "{not json" }));
    expect(corrupt.allPosts()).toHaveLength(rawPosts.length);
    const wrongVersion = repoWith(createMemoryStorage({ [LOCAL_NAMESPACE]: JSON.stringify({ version: 2, posts: [] }) }));
    expect(wrongVersion.allPosts()).toHaveLength(rawPosts.length);
  });

  it("produces identical output for identical data and input", () => {
    const run = () => {
      const repo = repoWith();
      repo.createRootPost({ boardId: "COMMUNITY", title: "Hello there", content: "First post." }, "LocalUser");
      return [repo.listBoards(), repo.listBoardPosts("COMMUNITY"), repo.getThread(ROOT_ID)];
    };
    expect(run()).toEqual(run());
  });
});
