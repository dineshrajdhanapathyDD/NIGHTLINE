import { describe, expect, it } from "vitest";
import {
  SchemaError,
  parseBoardPostsResponse,
  parseBoardsResponse,
  parsePost,
  parseSearchResponse,
  parseSessionResponse,
  parseSysopResponse,
  parseSystemStatus,
  parseThreadResponse,
} from "./schemas";

const ROOT_ID = "018f47a2-7c31-7d52-a0a4-6f5b7d72c001";
const REPLY_ID = "018f47a2-7c31-7d52-a0a4-6f5b7d72c002";

const rootPost = {
  postId: ROOT_ID,
  boardId: "TECH_TALK",
  threadId: ROOT_ID,
  handle: "NightOwl_7",
  title: "Preserving a terminal workflow",
  content: "Which keyboard-first habits still hold up well?",
  createdAt: "2026-12-02T10:20:30.123Z",
  updatedAt: "2026-12-02T10:20:30.123Z",
  status: "active",
};

const replyPost = {
  ...rootPost,
  postId: REPLY_ID,
  title: null,
  content: "Readable line wrapping and predictable focus matter most.",
};

describe("parsePost", () => {
  it("accepts design examples and drops unknown members", () => {
    const parsed = parsePost({ ...rootPost, userId: "u-1", PK: "POST#x" });
    expect(parsed).toEqual(rootPost);
    expect(parsed).not.toHaveProperty("userId");
    expect(parsePost(replyPost)).toEqual(replyPost);
  });

  it("rejects root/reply invariant violations", () => {
    expect(() => parsePost({ ...rootPost, title: null })).toThrow(SchemaError);
    expect(() => parsePost({ ...replyPost, title: "A reply title" })).toThrow(SchemaError);
  });

  it("rejects malformed fields", () => {
    expect(() => parsePost({ ...rootPost, boardId: "UNKNOWN" })).toThrow(SchemaError);
    expect(() => parsePost({ ...rootPost, createdAt: "2026-12-02 10:20:30" })).toThrow(SchemaError);
    expect(() => parsePost({ ...rootPost, content: "" })).toThrow(SchemaError);
    expect(() => parsePost({ ...rootPost, status: "hidden" })).toThrow(SchemaError);
    expect(() => parsePost({ ...rootPost, handle: "x" })).toThrow(SchemaError);
  });
});

describe("collection responses", () => {
  const page = { hasMore: false, nextCursor: null };

  it("parses a thread and checks replies belong to the root", () => {
    const parsed = parseThreadResponse({ post: rootPost, replies: [replyPost], page });
    expect(parsed.replies).toHaveLength(1);
    expect(() =>
      parseThreadResponse({ post: rootPost, replies: [{ ...replyPost, boardId: "CLOUD_LAB" }], page }),
    ).toThrow(SchemaError);
    expect(() => parseThreadResponse({ post: replyPost, replies: [], page })).toThrow(SchemaError);
  });

  it("requires board posts to be roots on the requested board", () => {
    expect(parseBoardPostsResponse({ posts: [rootPost], page }, "TECH_TALK").posts).toHaveLength(1);
    expect(() => parseBoardPostsResponse({ posts: [rootPost], page }, "CLOUD_LAB")).toThrow(SchemaError);
    expect(() => parseBoardPostsResponse({ posts: [replyPost], page })).toThrow(SchemaError);
  });

  it("requires a cursor exactly when hasMore is true", () => {
    expect(() => parseBoardPostsResponse({ posts: [], page: { hasMore: true, nextCursor: null } })).toThrow(
      SchemaError,
    );
    expect(() => parseBoardPostsResponse({ posts: [], page: { hasMore: false, nextCursor: "c" } })).toThrow(
      SchemaError,
    );
  });

  it("parses boards with unavailable metrics as null", () => {
    const parsed = parseBoardsResponse({
      boards: [
        {
          boardId: "TECH_TALK",
          name: "Tech Talk",
          description: "Hardware and software",
          threadCount: null,
          messageCount: 4,
          latestActivityAt: null,
        },
      ],
      unavailable: ["threadCount"],
    });
    expect(parsed.boards[0]?.threadCount).toBeNull();
    expect(() =>
      parseBoardsResponse({ boards: [{ ...parsed.boards[0], messageCount: -1 }], unavailable: [] }),
    ).toThrow(SchemaError);
  });
});

describe("search response", () => {
  const response = {
    results: [
      {
        postId: ROOT_ID,
        boardId: "TECH_TALK",
        threadId: ROOT_ID,
        handle: "NightOwl_7",
        title: "Preserving a terminal workflow",
        excerpt: "Which keyboard-first habits still hold up well?",
        createdAt: "2026-12-02T10:20:30.123Z",
      },
    ],
    page: { hasMore: true, nextCursor: "<opaque-signed-search-snapshot>" },
    search: { partial: true, truncated: false, reason: "WORK_BOUND_REACHED" },
  };

  it("parses results and the partial/truncated disclosure", () => {
    const parsed = parseSearchResponse(response);
    expect(parsed.search).toEqual({ partial: true, truncated: false, reason: "WORK_BOUND_REACHED" });
    expect(parsed.page.nextCursor).toBe("<opaque-signed-search-snapshot>");
  });

  it("rejects a missing or malformed search disclosure", () => {
    expect(() => parseSearchResponse({ ...response, search: undefined })).toThrow(SchemaError);
    expect(() => parseSearchResponse({ ...response, search: { partial: "yes", truncated: false, reason: null } })).toThrow(
      SchemaError,
    );
  });
});

describe("sysop response", () => {
  const live = {
    answer: "TECH_TALK is discussing keyboard-first workflows.",
    mode: "live",
    citations: [{ boardId: "TECH_TALK", threadId: ROOT_ID, postId: ROOT_ID, label: "Preserving a terminal workflow" }],
    observedAt: "2026-12-02T10:25:30.123Z",
    availability: { status: "available", reason: null },
  };

  it("parses live and fallback responses", () => {
    expect(parseSysopResponse(live).citations[0]?.postId).toBe(ROOT_ID);
    const fallback = parseSysopResponse({
      ...live,
      mode: "fallback",
      citations: [{ boardId: "TECH_TALK", label: "Board summary" }],
      availability: { status: "degraded", reason: "LIVE_AI_UNAVAILABLE" },
    });
    expect(fallback.mode).toBe("fallback");
    expect(fallback.citations[0]).toEqual({ boardId: "TECH_TALK", label: "Board summary" });
  });

  it("rejects unknown modes, availability, and missing observation time", () => {
    expect(() => parseSysopResponse({ ...live, mode: "creative" })).toThrow(SchemaError);
    expect(() => parseSysopResponse({ ...live, availability: { status: "ok", reason: null } })).toThrow(SchemaError);
    expect(() => parseSysopResponse({ ...live, observedAt: undefined })).toThrow(SchemaError);
  });
});

describe("session and status", () => {
  it("parses a session and rejects unknown roles", () => {
    const session = { handle: "NightOwl_7", role: "guest", expiresAt: "2026-12-03T10:15:30.123Z" };
    expect(parseSessionResponse({ session }).session).toEqual(session);
    expect(() => parseSessionResponse({ session: { ...session, role: "admin" } })).toThrow(SchemaError);
  });

  it("parses status with null metrics and rejects fabricated types", () => {
    const status = {
      bbsName: "NIGHTLINE",
      sessionHandle: null,
      counts: { boards: 5, threads: null, messages: null },
      ai: { status: "unverified", checkedAt: null },
      backend: { status: "ok" },
      serverTime: "2026-12-02T10:25:30.123Z",
      version: "0.1.0",
      observedAt: "2026-12-02T10:25:30.100Z",
      unavailable: ["counts.threads", "counts.messages"],
    };
    expect(parseSystemStatus(status).counts.threads).toBeNull();
    expect(parseSystemStatus({ ...status, version: null }).version).toBeNull();
    expect(() => parseSystemStatus({ ...status, observedAt: undefined })).toThrow(SchemaError);
    expect(() => parseSystemStatus({ ...status, counts: { ...status.counts, threads: "0" } })).toThrow(SchemaError);
  });
});
