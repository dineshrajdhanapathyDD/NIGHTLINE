import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "./config";
import { buildRoutes } from "./routes";

const base: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
};

function matchedPath(config: AppConfig, url: string): string | undefined {
  const matches = matchRoutes(buildRoutes(config), url);
  return matches?.at(-1)?.route.path;
}

describe("buildRoutes", () => {
  it.each([
    ["/", "/"],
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

  it("sends unknown paths to NotFound", () => {
    expect(matchedPath(base, "/no/such/page")).toBe("*");
  });
});
