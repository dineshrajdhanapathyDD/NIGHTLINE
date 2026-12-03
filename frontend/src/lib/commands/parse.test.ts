import { describe, expect, it } from "vitest";
import { format } from "./format";
import { BOARD_IDS, COMMAND_HELP, COMMAND_NAMES, type Command } from "./model";
import { editDistance, parse } from "./parse";

function parsed(input: string): Command {
  const result = parse(input);
  if (!result.ok) throw new Error(`expected ok for ${JSON.stringify(input)}: ${result.error.code}`);
  return result.command;
}

function failed(input: string) {
  const result = parse(input);
  if (result.ok) throw new Error(`expected error for ${JSON.stringify(input)}`);
  return result.error;
}

describe("parse: valid commands", () => {
  it("accepts every no-argument command case-insensitively", () => {
    for (const name of ["HELP", "BOARDS", "PROFILE", "STATUS", "GAME", "LOGOUT", "CLEAR"] as const) {
      expect(parsed(name)).toEqual({ name });
      expect(parsed(name.toLowerCase())).toEqual({ name });
      expect(parsed(`  ${name[0]}${name.slice(1).toLowerCase()}\t`)).toEqual({ name });
    }
  });

  it("parses READ with each of the five boards, board IDs case-insensitive", () => {
    for (const boardId of BOARD_IDS) {
      expect(parsed(`read ${boardId.toLowerCase()}`)).toEqual({ name: "READ", boardId });
    }
  });

  it("parses POST with and without a board", () => {
    expect(parsed("POST")).toEqual({ name: "POST", boardId: null });
    expect(parsed("post \t cloud_lab ")).toEqual({ name: "POST", boardId: "CLOUD_LAB" });
  });

  it("keeps SEARCH and SYSOP argument content, trimming only outer whitespace", () => {
    expect(parsed("search   rust  lang  ")).toEqual({ name: "SEARCH", keyword: "rust  lang" });
    expect(parsed("SYSOP What's new on <b>TECH_TALK</b>?")).toEqual({
      name: "SYSOP",
      question: "What's new on <b>TECH_TALK</b>?",
    });
  });

  it("enforces keyword 2-100 and question 1-1000 code points", () => {
    expect(parsed(`SEARCH ${"k".repeat(2)}`)).toEqual({ name: "SEARCH", keyword: "kk" });
    expect(parsed(`SEARCH ${"k".repeat(100)}`).name).toBe("SEARCH");
    expect(failed("SEARCH k").code).toBe("INVALID_ARGUMENT");
    expect(failed(`SEARCH ${"k".repeat(101)}`).code).toBe("INVALID_ARGUMENT");
    expect(parsed("SYSOP ?")).toEqual({ name: "SYSOP", question: "?" });
    expect(parsed(`SYSOP ${"q".repeat(1000)}`).name).toBe("SYSOP");
    expect(failed(`SYSOP ${"q".repeat(1001)}`).code).toBe("INVALID_ARGUMENT");
    // Astral characters count once each.
    expect(parsed(`SEARCH ${"😀".repeat(100)}`).name).toBe("SEARCH");
  });
});

describe("parse: errors", () => {
  it("rejects empty and whitespace-only input", () => {
    for (const input of ["", "   ", "\t \r\n"]) {
      const error = failed(input);
      expect(error.code).toBe("EMPTY_INPUT");
      expect(error.input).toBe(input);
    }
  });

  it("suggests the closest command for typos", () => {
    expect(failed("HLEP").suggestion).toBe("HELP");
    expect(failed("serch rust").suggestion).toBe("SEARCH rust");
    expect(failed("RAED TECH_TALK").suggestion).toBe("READ TECH_TALK");
    const unknown = failed("xyzzy");
    expect(unknown.code).toBe("UNKNOWN_COMMAND");
    expect(unknown.suggestion).toBeNull();
  });

  it("reports missing and invalid arguments with syntax and suggestion", () => {
    const missing = failed("READ");
    expect(missing.code).toBe("MISSING_ARGUMENT");
    expect(missing.syntax).toContain("TECH_TALK");
    expect(missing.suggestion).toBe("READ TECH_TALK");

    const typo = failed("READ CLOUD_LBA");
    expect(typo.code).toBe("INVALID_ARGUMENT");
    expect(typo.suggestion).toBe("READ CLOUD_LAB");
    expect(failed("POST retro").suggestion).toBe("POST RETRO_CORNER");
    expect(failed("READ NOWHERE_AT_ALL").suggestion).toBeNull();

    expect(failed("SEARCH").code).toBe("MISSING_ARGUMENT");
    expect(failed("SYSOP   ").code).toBe("MISSING_ARGUMENT");
  });

  it("rejects arguments on no-argument commands", () => {
    const error = failed("HELP me");
    expect(error.code).toBe("UNEXPECTED_ARGUMENT");
    expect(error.suggestion).toBe("HELP");
  });

  it("never echoes raw input in the message and preserves it in input", () => {
    const input = "<script>alert(1)</script>";
    const error = failed(input);
    expect(error.message).not.toContain("script");
    expect(error.input).toBe(input);
  });

  it("does not fold non-ASCII letters into command names", () => {
    expect(failed("ſearch rust").code).toBe("UNKNOWN_COMMAND");
  });
});

describe("format", () => {
  it("produces canonical input", () => {
    expect(format({ name: "HELP" })).toBe("HELP");
    expect(format({ name: "READ", boardId: "AI_FRONTIER" })).toBe("READ AI_FRONTIER");
    expect(format({ name: "POST", boardId: null })).toBe("POST");
    expect(format({ name: "POST", boardId: "COMMUNITY" })).toBe("POST COMMUNITY");
    expect(format({ name: "SEARCH", keyword: "a  b" })).toBe("SEARCH a  b");
    expect(format({ name: "SYSOP", question: "why?" })).toBe("SYSOP why?");
  });
});

describe("HELP metadata", () => {
  it("covers every command once with a parseable example", () => {
    expect(COMMAND_HELP.map((h) => h.name).sort()).toEqual([...COMMAND_NAMES].sort());
    for (const entry of COMMAND_HELP) {
      const example = parsed(entry.example);
      expect(example.name).toBe(entry.name);
      expect(format(example)).toBe(entry.example);
      expect(entry.syntax.startsWith(entry.name)).toBe(true);
    }
  });

  it("marks P1 commands with an availability note", () => {
    for (const entry of COMMAND_HELP) {
      expect(entry.availability === null).toBe(entry.priority === "P0");
    }
  });
});

describe("editDistance", () => {
  it("computes Levenshtein distance", () => {
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("HLEP", "HELP")).toBe(2);
    expect(editDistance("SERCH", "SEARCH")).toBe(1);
    expect(editDistance("GAME", "GAME")).toBe(0);
  });
});
