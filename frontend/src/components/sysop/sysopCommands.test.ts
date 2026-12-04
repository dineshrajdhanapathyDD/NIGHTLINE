import { describe, expect, it } from "vitest";
import { BOARD_IDS } from "../../lib/api/schemas";
import {
  BOARD_NAMES,
  closestBoard,
  matchBoard,
  parseSysopInput,
  QUESTION_ERROR,
  SHORTCUT_CHIPS,
  summarizeQuestion,
  TRENDING_QUESTION,
} from "./sysopCommands";
import { loadSampleData } from "../../lib/local/repository";

describe("parseSysopInput", () => {
  it("handles local commands in any case without a request", () => {
    expect(parseSysopInput("HELP")).toEqual({ kind: "help" });
    expect(parseSysopInput(" help ")).toEqual({ kind: "help" });
    expect(parseSysopInput("Clear")).toEqual({ kind: "clear" });
  });

  it("maps presets to real questions", () => {
    expect(parseSysopInput("TRENDING")).toEqual({ kind: "ask", input: { question: TRENDING_QUESTION } });
    expect(parseSysopInput("SUMMARIZE RETRO_CORNER")).toEqual({
      kind: "ask",
      input: { question: "Summarize the latest Retro Corner discussions", boardId: "RETRO_CORNER" },
    });
    expect(parseSysopInput("summarize cloud lab")).toEqual({
      kind: "ask",
      input: { question: "Summarize the latest Cloud Lab discussions", boardId: "CLOUD_LAB" },
    });
    expect(parseSysopInput("find modems")).toEqual({ kind: "ask", input: { question: "Find discussions about modems" } });
    expect(parseSysopInput("FIND dial-up modems")).toEqual({
      kind: "ask",
      input: { question: "Find discussions about dial-up modems" },
    });
  });

  it("sends free text that only starts with a keyword as typed", () => {
    expect(parseSysopInput("Summarize the latest Cloud Lab discussions")).toEqual({
      kind: "ask",
      input: { question: "Summarize the latest Cloud Lab discussions" },
    });
    expect(parseSysopInput("Find discussions about serverless")).toEqual({
      kind: "ask",
      input: { question: "Find discussions about serverless" },
    });
    expect(parseSysopInput("help me pick a board")).toEqual({ kind: "ask", input: { question: "help me pick a board" } });
  });

  it("reports typos, missing arguments, slash commands, and bad lengths", () => {
    expect(parseSysopInput("SUMMARIZE TECHTALK")).toEqual({
      kind: "error",
      message: "Unknown board TECHTALK. Did you mean SUMMARIZE TECH_TALK?",
    });
    expect(parseSysopInput("summarize zzzzzzzzzzzz")).toMatchObject({ kind: "error", message: expect.stringContaining("Use one of") });
    expect(parseSysopInput("SUMMARIZE")).toMatchObject({ kind: "error" });
    expect(parseSysopInput("FIND")).toMatchObject({ kind: "error", message: expect.stringContaining("FIND needs a topic") });
    expect(parseSysopInput("/quit")).toMatchObject({ kind: "error", message: expect.stringContaining("Unknown command /quit") });
    expect(parseSysopInput("   ")).toEqual({ kind: "error", message: QUESTION_ERROR });
    expect(parseSysopInput("a".repeat(1001))).toEqual({ kind: "error", message: QUESTION_ERROR });
  });
});

describe("board matching", () => {
  it("keeps board names identical to sample-data/boards.json", () => {
    const fromSample = Object.fromEntries(loadSampleData().boards.map((b) => [b.boardId, b.name]));
    expect(BOARD_NAMES).toEqual(fromSample);
  });

  it("matches IDs and names and suggests near misses only", () => {
    for (const id of BOARD_IDS) {
      expect(matchBoard(id.toLowerCase())).toBe(id);
      expect(matchBoard(BOARD_NAMES[id])).toBe(id);
    }
    expect(closestBoard("CLOUD_LB")).toBe("CLOUD_LAB");
    expect(closestBoard("ai-fronteir")).toBe("AI_FRONTIER");
    expect(closestBoard("xyz")).toBeNull();
  });

  it("chips run inputs that parse to the action they describe", () => {
    for (const chip of SHORTCUT_CHIPS) {
      const command = parseSysopInput(chip.input);
      expect(command.kind === "ask").toBe(chip.sends);
      if (command.kind === "ask") expect(command.input.question).toBe(chip.hint);
    }
    expect(summarizeQuestion("COMMUNITY")).toBe("Summarize the latest Community discussions");
  });
});
