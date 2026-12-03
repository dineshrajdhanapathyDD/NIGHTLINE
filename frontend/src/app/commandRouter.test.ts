import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { format } from "../lib/commands/format";
import { BOARD_IDS, COMMAND_NAMES, type Command } from "../lib/commands/model";
import { parse } from "../lib/commands/parse";
import { navigationItems } from "../lib/state/feature";
import { commandForNavPath, routeCommand, searchPath } from "./commandRouter";
import type { AppConfig } from "./config";
import { buildRoutes } from "./routes";
import { matchRoutes } from "react-router";

const BASE: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
  demoEnabled: false,
};
const ALL: AppConfig = { ...BASE, statusEnabled: true, gameEnabled: true, moderationEnabled: true, fileLibraryEnabled: true };

function routeOf(input: string, config: AppConfig = BASE) {
  const result = parse(input);
  if (!result.ok) throw new Error(`parse failed: ${input}`);
  return routeCommand(result.command, config);
}

describe("routeCommand", () => {
  it.each([
    ["BOARDS", "/boards"],
    ["READ TECH_TALK", "/boards/TECH_TALK"],
    ["POST", "/boards"],
    ["POST CLOUD_LAB", "/compose/CLOUD_LAB"],
    ["SEARCH serverless lambda", "/search?q=serverless+lambda"],
    ["SYSOP what is new?", "/sysop"],
    ["PROFILE", "/profile"],
  ])("%s navigates to %s", (input, to) => {
    expect(routeOf(input)).toMatchObject({ kind: "navigate", to });
  });

  it("keeps the Sysop question in router state, not the URL", () => {
    expect(routeOf("SYSOP hello there")).toEqual({
      kind: "navigate",
      to: "/sysop",
      note: "Opening the Sysop.",
      state: { question: "hello there" },
    });
  });

  it.each([
    ["HELP", "help"],
    ["CLEAR", "clear"],
    ["LOGOUT", "logout"],
  ])("%s is a terminal action", (input, kind) => {
    expect(routeOf(input)).toEqual({ kind });
  });

  it("routes STATUS and GAME only when their flags are on", () => {
    expect(routeOf("STATUS")).toEqual({ kind: "unavailable", name: "STATUS" });
    expect(routeOf("GAME")).toEqual({ kind: "unavailable", name: "GAME" });
    expect(routeOf("STATUS", { ...BASE, statusEnabled: true })).toMatchObject({ kind: "navigate", to: "/status" });
    expect(routeOf("GAME", { ...BASE, gameEnabled: true })).toMatchObject({ kind: "navigate", to: "/game" });
    expect(routeOf("GAME", { ...BASE, statusEnabled: true })).toEqual({ kind: "unavailable", name: "GAME" });
  });

  it("builds the same search URL as the search form", () => {
    expect(searchPath("cold start", "CLOUD_LAB")).toBe("/search?q=cold+start&boardId=CLOUD_LAB");
    expect(searchPath("cold start")).toBe("/search?q=cold+start");
  });

  it("sends every navigating command to a registered route when enabled", () => {
    const commands: Command[] = [
      ...COMMAND_NAMES.filter((n) => !["READ", "POST", "SEARCH", "SYSOP"].includes(n)).map((name) => ({ name }) as Command),
      ...BOARD_IDS.map((boardId) => ({ name: "READ", boardId }) as const),
      ...BOARD_IDS.map((boardId) => ({ name: "POST", boardId }) as const),
      { name: "POST", boardId: null },
      { name: "SEARCH", keyword: "serverless" },
      { name: "SYSOP", question: "hi" },
    ];
    const routes = buildRoutes(ALL);
    for (const command of commands) {
      const action = routeCommand(command, ALL);
      if (action.kind !== "navigate") continue;
      const path = action.to.split("?")[0]!;
      expect(matchRoutes(routes, path)?.at(-1)?.route.path, format(command)).not.toBe("*");
    }
  });
});

describe("nav and command consistency", () => {
  it.each([
    ["P0 only", BASE],
    ["all flags", ALL],
  ])("every nav link for a command uses that command's route (%s)", (_label, config) => {
    const items = navigationItems(config, "moderator");
    for (const item of items) {
      const name = commandForNavPath(item.to, config);
      if (name === null) continue;
      const input = name === "SEARCH" ? "SEARCH ab" : name === "SYSOP" ? "SYSOP hi" : name;
      const action = routeOf(input, config);
      expect(action.kind).toBe("navigate");
      if (action.kind === "navigate") expect(action.to.split("?")[0]).toBe(item.to);
    }
  });

  it("every enabled argument-free navigating command has a visible nav control", () => {
    for (const config of [BASE, ALL]) {
      const paths = navigationItems(config, "guest").map((i) => i.to);
      for (const name of ["BOARDS", "PROFILE", "STATUS", "GAME"] as const) {
        const action = routeCommand({ name }, config);
        if (action.kind === "navigate") expect(paths).toContain(action.to);
        else expect(paths).not.toContain(`/${name.toLowerCase()}`);
      }
      expect(paths).toContain("/search");
      expect(paths).toContain("/sysop");
    }
  });

  it("maps nav paths without a command to null", () => {
    expect(commandForNavPath("/", ALL)).toBeNull();
    expect(commandForNavPath("/terminal", ALL)).toBeNull();
    expect(commandForNavPath("/boards", ALL)).toBe("BOARDS");
    expect(commandForNavPath("/status", BASE)).toBeNull();
  });

  // **Validates: Requirements 3.6, 3.7**
  it("routes any search keyword to /search with the keyword preserved in q", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 2, maxLength: 100 }), (keyword) => {
        const action = routeCommand({ name: "SEARCH", keyword }, BASE);
        if (action.kind !== "navigate") return false;
        const url = new URL(action.to, "http://local");
        return url.pathname === "/search" && url.searchParams.get("q") === keyword;
      }),
    );
  });
});
