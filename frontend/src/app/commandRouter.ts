/**
 * Shared command router (Requirements 3.6, 3.7). One pure function maps each
 * parsed command to the route of its visible control, or to a terminal action.
 * The terminal command runner executes these results and the persistent nav
 * labels its links with the same mapping, so a command and its visible control
 * always lead to the same place. No React, DOM, or network imports.
 */

import type { Command, CommandName } from "../lib/commands/model";
import type { AppConfig } from "./config";

/** Feature flags the router needs; a full `AppConfig` satisfies this. */
export type RouterFlags = Pick<AppConfig, "statusEnabled" | "gameEnabled">;

export interface NavigateAction {
  readonly kind: "navigate";
  /** Path plus query string, exactly as the visible control links to it. */
  readonly to: string;
  /** Short transcript note describing the navigation. */
  readonly note: string;
  /** Router state for values that must not travel in the URL (Sysop question). */
  readonly state?: { readonly question: string };
}

export type CommandAction =
  | NavigateAction
  | { readonly kind: "help" }
  | { readonly kind: "clear" }
  | { readonly kind: "logout" }
  | { readonly kind: "unavailable"; readonly name: CommandName };

/** Whether a priority-gated command is enabled on this deployment. */
export function isRoutable(flags: RouterFlags, name: CommandName): boolean {
  if (name === "STATUS") return flags.statusEnabled;
  if (name === "GAME") return flags.gameEnabled;
  return true;
}

/** `/search?q=...&boardId=...`, the same URL the search form produces. */
export function searchPath(keyword: string, boardId?: string | null): string {
  const params = new URLSearchParams({ q: keyword });
  if (boardId) params.set("boardId", boardId);
  return `/search?${params.toString()}`;
}

function navigate(to: string, note: string, state?: { readonly question: string }): NavigateAction {
  return state === undefined ? { kind: "navigate", to, note } : { kind: "navigate", to, note, state };
}

export function routeCommand(command: Command, flags: RouterFlags): CommandAction {
  if (!isRoutable(flags, command.name)) return { kind: "unavailable", name: command.name };
  switch (command.name) {
    case "HELP":
      return { kind: "help" };
    case "CLEAR":
      return { kind: "clear" };
    case "LOGOUT":
      return { kind: "logout" };
    case "BOARDS":
      return navigate("/boards", "Opening the board list.");
    case "READ":
      return navigate(`/boards/${command.boardId}`, `Opening ${command.boardId}.`);
    case "POST":
      return command.boardId === null
        ? navigate("/boards", "Choose a board, then use its compose action.")
        : navigate(`/compose/${command.boardId}`, `Composing on ${command.boardId}.`);
    case "SEARCH":
      return navigate(searchPath(command.keyword), "Opening search.");
    case "SYSOP":
      // The question travels in router state, not the URL.
      return navigate("/sysop", "Opening the Sysop.", { question: command.question });
    case "PROFILE":
      return navigate("/profile", "Opening your profile.");
    case "STATUS":
      return navigate("/status", "Opening system status.");
    case "GAME":
      return navigate("/game", "Opening CODEBREAKER.");
  }
}

/**
 * Commands whose visible nav control opens a fixed route. The route comes from
 * `routeCommand`, so the nav and the terminal cannot drift apart.
 */
const NAV_COMMANDS: readonly Command[] = [
  { name: "BOARDS" },
  { name: "SEARCH", keyword: "" },
  { name: "SYSOP", question: "" },
  { name: "PROFILE" },
  { name: "STATUS" },
  { name: "GAME" },
];

function pathOnly(to: string): string {
  const index = to.indexOf("?");
  return index === -1 ? to : to.slice(0, index);
}

/** The command a visible nav link is equivalent to, or null when no command opens that route. */
export function commandForNavPath(path: string, flags: RouterFlags): CommandName | null {
  for (const command of NAV_COMMANDS) {
    const action = routeCommand(command, flags);
    if (action.kind === "navigate" && pathOnly(action.to) === path) return command.name;
  }
  return null;
}
