import { describe, expect, it } from "vitest";
import { ApiError } from "../api/errors";
import { parseSearchResponse, type BoardId, type Post } from "../api/schemas";
import { createLocalRepository, createMemoryStorage } from "./repository";
import {
  MAX_CANDIDATES,
  normalizeQuery,
  rankCandidates,
  searchPosts,
  selectPostTerms,
  tokenize,
  type SearchSource,
} from "./search";

function post(n: number, fields: Partial<Post> & { content: string }): Post {
  const postId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const createdAt = new Date(Date.UTC(2025, 0, 1) + n * 60_000).toISOString();
  return {
    postId,
    boardId: "TECH_TALK" as BoardId,
    threadId: postId,
    handle: "Tester",
    title: "Synthetic post",
    createdAt,
    updatedAt: createdAt,
    status: "active",
    ...fields,
  };
}

function source(posts: Post[]): SearchSource {
  const byId = new Map(posts.map((p) => [p.postId, p]));
  return { posts, rootOf: (id) => byId.get(id) };
}

function sampleSource(): SearchSource {
  const repo = createLocalRepository({ storage: createMemoryStorage(), now: () => 0 });
  return { posts: repo.allPosts(), rootOf: (id) => repo.findPost(id) };
}

describe("tokenization (design 5.1)", () => {
  it("applies NFKC, case folding, stop words, and the 2-24 length bound", () => {
    expect(tokenize("ＳＥＲＶＥＲＬＥＳＳ and the Cold-Starts!")).toEqual(["serverless", "cold", "starts"]);
    expect(tokenize(`a b ok ${"x".repeat(24)} ${"y".repeat(25)} Straße`)).toEqual(["ok", "x".repeat(24), "strasse"]);
  });

  it("selects up to 8 title tokens, then content tokens by frequency then lexical order", () => {
    const title = "alpha bravo charlie delta echo foxtrot golf hotel india";
    const terms = selectPostTerms(title, "zulu zulu yankee india");
    expect(terms.slice(0, 8).map((t) => t.token)).toEqual(
      ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"],
    );
    expect(terms.slice(8).map((t) => t.token)).toEqual(["zulu", "india", "yankee"]);
    expect(terms.find((t) => t.token === "india")).toEqual({ token: "india", titleFrequency: 1, contentFrequency: 1 });
    expect(selectPostTerms(null, Array.from({ length: 30 }, (_, i) => `w${i}x`).join(" "))).toHaveLength(24);
  });

  it("keeps the first three unique query terms and flags the term bound", () => {
    expect(normalizeQuery("Cold cold starts")).toEqual({ terms: ["cold", "starts"], termBoundReached: false });
    expect(normalizeQuery("one two three four")).toEqual({ terms: ["one", "two", "three"], termBoundReached: true });
  });
});

describe("scoring and order (design 5.2)", () => {
  it("scores 20 per term + 8 x title tf (cap 3) + content tf (cap 5), then createdAt DESC, postId DESC", () => {
    const titled = post(1, { title: "Zebra notes", content: "plain" }); // 20 + 8 = 28
    const heavy = post(2, { title: "Other notes", content: "zebra ".repeat(9) }); // 20 + 5 = 25
    const light = post(3, { title: "More notes", content: "zebra" }); // 21
    const tieOld = post(4, { title: "Tie one", content: "zebra" }); // 21, newer than 3
    const ranked = rankCandidates([titled, heavy, light, tieOld], normalizeQuery("zebra"));
    expect(ranked.candidates).toEqual([
      { postId: titled.postId, score: 28 },
      { postId: heavy.postId, score: 25 },
      { postId: tieOld.postId, score: 21 },
      { postId: light.postId, score: 21 },
    ]);
    expect(ranked.search).toEqual({ partial: false, truncated: false, reason: null });
  });

  it("requires every term (AND) and honors the board filter", () => {
    const both = post(1, { content: "cold starts" });
    const one = post(2, { content: "cold only" });
    const other = post(3, { content: "cold starts", boardId: "CLOUD_LAB" });
    expect(rankCandidates([both, one, other], normalizeQuery("cold starts")).candidates.map((c) => c.postId)).toEqual([
      other.postId,
      both.postId,
    ]);
    expect(
      rankCandidates([both, one, other], normalizeQuery("cold starts"), "TECH_TALK").candidates.map((c) => c.postId),
    ).toEqual([both.postId]);
  });
});

describe("partial and truncated semantics (design 5.4)", () => {
  it("truncates at 60 candidates and pages the snapshot exactly once", () => {
    const posts = Array.from({ length: 61 }, (_, i) => post(i + 1, { content: "zebra" }));
    const first = searchPosts(source(posts), { q: "zebra", limit: 50 });
    expect(first.search).toEqual({ partial: false, truncated: true, reason: "RESULT_BOUND_REACHED" });
    expect(first.results).toHaveLength(50);
    const second = searchPosts(source(posts), { q: "zebra", limit: 50, cursor: first.page.nextCursor as string });
    expect(second.results).toHaveLength(MAX_CANDIDATES - 50);
    expect(second.page).toEqual({ hasMore: false, nextCursor: null });
    expect(second.search).toEqual(first.search);
    const ids = [...first.results, ...second.results].map((r) => r.postId);
    expect(new Set(ids).size).toBe(MAX_CANDIDATES);
  });

  it("reports a cut 150-entry term window as partial, combined with truncation", () => {
    const posts = Array.from({ length: 151 }, (_, i) => post(i + 1, { content: "zebra" }));
    expect(searchPosts(source(posts), { q: "zebra" }).search).toEqual({
      partial: true,
      truncated: true,
      reason: "MULTIPLE_SEARCH_BOUNDS_REACHED",
    });
  });

  it("reports the query-term bound and both work bounds", () => {
    const few = [post(1, { content: "one two three four" })];
    expect(searchPosts(source(few), { q: "one two three four" }).search).toEqual({
      partial: true,
      truncated: false,
      reason: "QUERY_TERM_BOUND_REACHED",
    });
    const many = Array.from({ length: 151 }, (_, i) => post(i + 1, { content: i < 50 ? "zebra yak" : "zebra" }));
    expect(searchPosts(source(many), { q: "zebra yak cat dog" }).search).toEqual({
      partial: true,
      truncated: false,
      reason: "MULTIPLE_WORK_BOUNDS_REACHED",
    });
  });

  it("returns an empty page without error when no searchable terms remain", () => {
    const response = searchPosts(sampleSource(), { q: "the and of" });
    expect(response).toEqual({
      results: [],
      page: { hasMore: false, nextCursor: null },
      search: { partial: false, truncated: false, reason: "NO_SEARCHABLE_TERMS" },
    });
  });
});

describe("public search over sample data", () => {
  it("finds serverless posts with public result shapes and reply context", () => {
    const response = parseSearchResponse(searchPosts(sampleSource(), { q: "serverless" }));
    expect(response.results.length).toBeGreaterThanOrEqual(3);
    expect(response.results.some((r) => r.title === "Serverless cold starts in practice")).toBe(true);
    for (const result of response.results) {
      expect(Object.keys(result).sort()).toEqual(
        ["boardId", "createdAt", "excerpt", "handle", "postId", "threadId", "title"],
      );
      if (result.title === null) expect(result.excerpt).toMatch(/^Reply in "/);
      expect(Array.from(result.excerpt).length).toBeLessThanOrEqual(240);
    }
    expect(new Set(response.results.map((r) => r.boardId)).size).toBeGreaterThan(1);
  });

  it("is deterministic and validates input and cursor scope", () => {
    expect(searchPosts(sampleSource(), { q: "serverless" })).toEqual(searchPosts(sampleSource(), { q: "serverless" }));
    const codeOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as ApiError).code;
      }
      return "none";
    };
    expect(codeOf(() => searchPosts(sampleSource(), { q: "x" }))).toBe("VALIDATION_ERROR");
    expect(codeOf(() => searchPosts(sampleSource(), { q: "serverless", limit: 51 }))).toBe("VALIDATION_ERROR");
    const posts = Array.from({ length: 3 }, (_, i) => post(i + 1, { content: "zebra" }));
    const cursor = searchPosts(source(posts), { q: "zebra", limit: 1 }).page.nextCursor as string;
    expect(codeOf(() => searchPosts(source(posts), { q: "yak", cursor }))).toBe("INVALID_CURSOR");
    expect(codeOf(() => searchPosts(source(posts), { q: "zebra", boardId: "CLOUD_LAB", cursor }))).toBe("INVALID_CURSOR");
  });
});
