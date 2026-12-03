import { describe, expect, it } from "vitest";
import { ApiError } from "../api/errors";
import { parseSysopResponse, type SysopResponse } from "../api/schemas";
import {
  LOCAL_AVAILABILITY,
  LOCAL_SCOPE_TEXT,
  MAX_ANSWER_WORDS,
  NO_MATCH_TEXT,
  answerLocalSysop,
  classifyQuestion,
  type LocalSysopInput,
} from "./fallback";
import { createLocalRepository, createMemoryStorage, type LocalRepository } from "./repository";

const OBSERVED = Date.parse("2025-04-01T12:00:00.000Z");
const TERMINAL_ROOT = "5eed0000-0000-4000-8000-000000000001";
const TERMINAL_REPLY = "5eed0000-0000-4000-8000-000000000002";

function repo(): LocalRepository {
  return createLocalRepository({ storage: createMemoryStorage(), now: () => OBSERVED });
}

function ask(input: LocalSysopInput, r: LocalRepository = repo()): SysopResponse {
  return answerLocalSysop(r, input, { now: () => OBSERVED });
}

/** Every citation resolves to a real record; post citations use the root threadId. */
function expectGrounded(response: SysopResponse, r: LocalRepository): void {
  expect(parseSysopResponse(response)).toEqual(response);
  expect(response.mode).toBe("fallback");
  expect(response.availability).toEqual(LOCAL_AVAILABILITY);
  expect(response.observedAt).toBe("2025-04-01T12:00:00.000Z");
  expect(response.citations.length).toBeLessThanOrEqual(5);
  expect(response.answer.split(/\s+/).length).toBeLessThanOrEqual(MAX_ANSWER_WORDS);
  for (const citation of response.citations) {
    if (citation.postId === undefined) continue;
    const post = r.findPost(citation.postId);
    expect(post).toBeDefined();
    expect(post?.boardId).toBe(citation.boardId);
    expect(citation.threadId).toBe(post?.threadId);
    expect(r.findPost(citation.threadId as string)?.threadId).toBe(citation.threadId);
  }
}

describe("intent classification", () => {
  it("maps each question family to its fixed retrieval plan", () => {
    const { boards } = repo();
    expect(classifyQuestion("help me here", boards, { threadId: TERMINAL_ROOT }).intent).toBe("thread");
    expect(classifyQuestion("Which board should I use for serverless?", boards).intent).toBe("board_guidance");
    expect(classifyQuestion("Summarize Tech Talk", boards).intent).toBe("board_summary");
    expect(classifyQuestion("anything", boards, { boardId: "CLOUD_LAB" }).intent).toBe("topic_discovery");
    expect(classifyQuestion("What is new?", boards, { boardId: "CLOUD_LAB" }).intent).toBe("board_summary");
    expect(classifyQuestion("Find discussions about serverless", boards)).toMatchObject({
      intent: "topic_discovery",
      terms: ["serverless"],
    });
    expect(classifyQuestion("What is happening in the community?", boards).intent).toBe("community_summary");
  });

  it("treats everyone/everybody/anybody as filler, matching the backend fallback", () => {
    const r = repo();
    for (const q of ["What is everyone discussing today?", "What is everybody talking about?", "What is anybody discussing?"]) {
      expect(classifyQuestion(q, r.boards)).toMatchObject({ intent: "community_summary", terms: [] });
    }
    const response = ask({ question: "What is everyone discussing today?" }, r);
    expectGrounded(response, r);
    expect(response.answer).toMatch(/^Recent retrieved NIGHTLINE activity includes /);
    expect(response.citations.length).toBeGreaterThan(0);
  });
});

describe("deterministic local Sysop fallback", () => {
  it("answers topic discovery with grounded root and post citations", () => {
    const r = repo();
    const response = ask({ question: "Find discussions about serverless" }, r);
    expectGrounded(response, r);
    expect(response.answer).toMatch(/^The bounded search found \d+ retrieved discussions? matching "serverless"\./);
    expect(response.answer).toContain('"Serverless cold starts in practice"');
    expect(response.citations.length).toBeGreaterThan(0);
  });

  it("summarizes a board with verified counts and latest activity", () => {
    const r = repo();
    const response = ask({ question: "Give me a summary of Tech Talk" }, r);
    expectGrounded(response, r);
    const board = r.getBoard("TECH_TALK").board;
    expect(response.answer).toContain(
      `Tech Talk (TECH_TALK) has ${board.threadCount} threads and ${board.messageCount} messages and recent activity at ${board.latestActivityAt}.`,
    );
    expect(response.citations.every((c) => c.boardId === "TECH_TALK" && c.threadId === c.postId)).toBe(true);
  });

  it("helps with a thread using only handles from the retrieved thread", () => {
    const r = repo();
    const response = ask({ question: "What are people saying here?", threadId: TERMINAL_ROOT }, r);
    expectGrounded(response, r);
    expect(response.answer).toMatch(/^In the retrieved thread "Preserving a terminal workflow" on Tech Talk \(TECH_TALK\), NightOwl_7/);
    const thread = r.getThread(TERMINAL_ROOT);
    const handles = new Set([thread.post, ...thread.replies].map((p) => p.handle));
    for (const handle of ["ModemMara", "PromptSmith", "LambdaLou"].filter((h) => !handles.has(h))) {
      expect(response.answer).not.toContain(handle);
    }
    expect(response.citations[0]).toEqual({
      boardId: "TECH_TALK",
      threadId: TERMINAL_ROOT,
      postId: TERMINAL_ROOT,
      label: "Preserving a terminal workflow",
    });
    expect(response.citations.slice(1).every((c) => c.threadId === TERMINAL_ROOT && c.postId !== TERMINAL_ROOT)).toBe(true);
  });

  it("rejects reply context with ROOT_POST_REQUIRED", () => {
    expect(() => ask({ question: "Explain", threadId: TERMINAL_REPLY })).toThrow(ApiError);
    try {
      ask({ question: "Explain", threadId: TERMINAL_REPLY });
    } catch (error) {
      expect((error as ApiError).code).toBe("ROOT_POST_REQUIRED");
    }
  });

  it("gives board guidance from descriptions, or lists boards without forcing a choice", () => {
    const r = repo();
    const match = ask({ question: "Which board should I use for a serverless question?" }, r);
    expectGrounded(match, r);
    expect(match.answer).toMatch(/^Based on current board descriptions, Cloud Lab \(CLOUD_LAB\) is the closest match because its description mentions serverless\./);
    expect(match.citations[0]).toEqual({ boardId: "CLOUD_LAB", label: "Cloud Lab board" });

    const none = ask({ question: "Which board fits quantum knitting?" }, r);
    expectGrounded(none, r);
    expect(none.answer).toMatch(/^No board description directly matches that topic, so no single board is recommended\./);
    expect(none.citations.map((c) => c.boardId)).toEqual(r.boards.map((b) => b.boardId));
  });

  it("summarizes recent community activity", () => {
    const r = repo();
    const response = ask({ question: "What is new on NIGHTLINE?" }, r);
    expectGrounded(response, r);
    expect(response.answer).toMatch(/^Recent retrieved NIGHTLINE activity includes /);
    expect(response.citations).toHaveLength(5);
  });

  it("states explicitly when the sample data has no match and cites nothing", () => {
    const r = repo();
    const response = ask({ question: "Find posts about xylophones" }, r);
    expectGrounded(response, r);
    expect(response.answer.startsWith(NO_MATCH_TEXT)).toBe(true);
    expect(response.answer).toContain(LOCAL_SCOPE_TEXT);
    expect(response.answer).toContain("TECH_TALK");
    expect(response.citations).toEqual([]);
  });

  it("returns identical output for identical data and input", () => {
    const questions: LocalSysopInput[] = [
      { question: "Find discussions about serverless" },
      { question: "Summarize Cloud Lab" },
      { question: "Help", threadId: TERMINAL_ROOT },
      { question: "Which board for retro modems?" },
      { question: "What is new?" },
    ];
    for (const input of questions) expect(ask(input)).toEqual(ask(input));
  });

  it("includes newly created local posts as grounding", () => {
    const r = repo();
    const { post } = r.createRootPost(
      { boardId: "AI_FRONTIER", title: "Xylophone tuning agents", content: "An agent that tunes a xylophone." },
      "LocalUser",
    );
    const response = ask({ question: "Find posts about xylophone" }, r);
    expectGrounded(response, r);
    expect(response.citations[0]).toMatchObject({ threadId: post.postId, postId: post.postId });
  });

  it("validates the question and context", () => {
    expect(() => ask({ question: "   " })).toThrow(ApiError);
    expect(() => ask({ question: "x".repeat(1001) })).toThrow(ApiError);
    expect(() => ask({ question: "Help", boardId: "CLOUD_LAB", threadId: TERMINAL_ROOT })).toThrow(ApiError);
  });
});
