import type { Command } from "./model";

/**
 * Produce canonical terminal input for a command: uppercase command name and a
 * single space before the argument. Argument content is emitted unchanged.
 */
export function format(command: Command): string {
  switch (command.name) {
    case "READ":
      return `READ ${command.boardId}`;
    case "POST":
      return command.boardId === null ? "POST" : `POST ${command.boardId}`;
    case "SEARCH":
      return `SEARCH ${command.keyword}`;
    case "SYSOP":
      return `SYSOP ${command.question}`;
    default:
      return command.name;
  }
}
