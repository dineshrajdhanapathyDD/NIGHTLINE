import type { ReactElement } from "react";
import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import { TerminalHome } from "../components/terminal/TerminalHome";
import type { AppConfig } from "./config";
import { EnterRoute, type EnterRouteProps } from "./EnterRoute";
import { buildRoutes } from "./routes";

const base: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
  demoEnabled: false,
};

function matchedPath(config: AppConfig, url: string): string | undefined {
  const matches = matchRoutes(buildRoutes(config), url);
  return matches?.at(-1)?.route.path;
}

describe("buildRoutes", () => {
  it.each([
    ["/", "/"],
    ["/enter", "/enter"],
    ["/terminal", "/terminal"],
    ["/boards", "/boards"],
    ["/boards/general", "/boards/:boardId"],
    ["/threads/t-1", "/threads/:threadId"],
    ["/search", "/search"],
    ["/sysop", "/sysop"],
    ["/profile", "/profile"],
  ])("registers P0 route %s", (url, path) => {
    expect(matchedPath(base, url)).toBe(path);
  });

  it.each(["/status", "/game", "/moderation", "/moderation/reports/r-1", "/library"])(
    "sends disabled route %s to NotFound",
    (url) => {
      expect(matchedPath(base, url)).toBe("*");
    },
  );

  it("registers each P1/P2 route only when its own flag is on", () => {
    const cases: [keyof AppConfig, string][] = [
      ["statusEnabled", "/status"],
      ["gameEnabled", "/game"],
      ["moderationEnabled", "/moderation"],
      ["fileLibraryEnabled", "/library"],
    ];
    for (const [flag, url] of cases) {
      const config = { ...base, [flag]: true };
      expect(matchedPath(config, url)).toBe(url);
      for (const [, otherUrl] of cases.filter(([other]) => other !== flag)) {
        expect(matchedPath(config, otherUrl)).toBe("*");
      }
    }
  });

  it("renders the terminal home view at /terminal", () => {
    const element = matchRoutes(buildRoutes(base), "/terminal")?.at(-1)?.route.element as ReactElement;
    expect(element.type).toBe(TerminalHome);
  });

  it("passes VITE_DEMO_ENABLED to the entry route", () => {
    for (const demoEnabled of [false, true]) {
      const element = matchRoutes(buildRoutes({ ...base, demoEnabled }), "/enter")?.at(-1)?.route
        .element as ReactElement<EnterRouteProps>;
      expect(element.type).toBe(EnterRoute);
      expect(element.props.demoEnabled).toBe(demoEnabled);
    }
  });

  it("sends unknown paths to NotFound", () => {
    expect(matchedPath(base, "/no/such/page")).toBe("*");
  });
});
