// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../../app/config";
import { buildRoutes } from "../../app/routes";
import type { ApiClient } from "../../lib/api/client";
import { COMMAND_HELP } from "../../lib/commands/model";
import { createLocalApiClient } from "../../lib/local/client";
import { createMemoryStorage } from "../../lib/local/repository";
import { FeatureProvider } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { TerminalProvider } from "../../lib/state/terminal";
import { WELCOME_TEXT } from "./TerminalHome";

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

function localClient(): ApiClient {
  return createLocalApiClient({ storage: createMemoryStorage() });
}

function moderatorClient(): ApiClient {
  return {
    ...localClient(),
    getCurrentSession: () =>
      Promise.resolve({ session: { handle: "DemoMod", role: "moderator", expiresAt: "2999-01-01T00:00:00.000Z" } }),
  };
}

function setup(config: AppConfig = BASE, client: ApiClient = localClient()) {
  const router = createMemoryRouter(buildRoutes(config), { initialEntries: ["/terminal"] });
  render(
    <FeatureProvider config={config} client={client}>
      <SessionProvider>
        <TerminalProvider storage={{ getItem: () => null, setItem: () => {} }}>
          <RouterProvider router={router} />
        </TerminalProvider>
      </SessionProvider>
    </FeatureProvider>,
  );
  return { router, user: userEvent.setup() };
}

function quickLinkLabels(): string[] {
  const nav = screen.getByRole("navigation", { name: "Main menu" });
  return within(nav)
    .getAllByRole("link")
    .map((a) => a.textContent ?? "");
}

afterEach(cleanup);

describe("TerminalHome", () => {
  it("shows a heading and the BBS welcome", () => {
    setup();
    expect(screen.getByRole("heading", { level: 1, name: "NIGHTLINE Terminal" })).toBeTruthy();
    expect(screen.getByText("Type HELP for commands, or pick an area below.")).toBeTruthy();
    // TypingText keeps the full welcome available to assistive tech while it types.
    expect(screen.getByTestId("terminal-welcome").textContent).toContain(WELCOME_TEXT);
  });

  it("numbers the menu and shows each area's command", () => {
    setup();
    const nav = screen.getByRole("navigation", { name: "Main menu" });
    const items = within(nav).getAllByRole("listitem");
    expect(items[0]?.textContent).toMatch(/^\[01\]Boards/);
    expect(items[0]?.textContent).toContain("BOARDS");
    expect(items[1]?.textContent).toContain("SEARCH");
  });

  it("lists every command from COMMAND_HELP with availability, outside the transcript", () => {
    setup();
    const commands = screen.getByRole("region", { name: "Commands" });
    for (const help of COMMAND_HELP) {
      expect(within(commands).getByText(help.syntax, { selector: "dt" })).toBeTruthy();
    }
    expect(commands.textContent).toContain("Not enabled on this node.");
    // The shared transcript stays empty; the home view does not duplicate it.
    const log = screen.getByRole("log", { name: "Terminal transcript" });
    expect(within(log).queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.getAllByRole("textbox", { name: "Command" })).toHaveLength(1);
  });

  it("marks P1 commands as enabled when their flags are on", () => {
    setup({ ...BASE, statusEnabled: true, gameEnabled: true });
    const commands = screen.getByRole("region", { name: "Commands" });
    expect(commands.textContent).toContain("Enabled on this node.");
    expect(commands.textContent).not.toContain("Not enabled on this node.");
  });

  it("offers only P0 quick links by default", () => {
    setup();
    expect(quickLinkLabels()).toEqual(["Boards", "Search", "Sysop", "Profile"]);
  });

  it("adds Status, Game, and Library links when flagged, and Moderation only for moderators", async () => {
    setup(ALL);
    expect(quickLinkLabels()).toEqual(["Boards", "Search", "Sysop", "Profile", "Status", "Game", "Library"]);
    cleanup();
    setup(ALL, moderatorClient());
    await waitFor(() => expect(quickLinkLabels()).toContain("Moderation"));
    expect(quickLinkLabels()).toEqual(["Boards", "Search", "Sysop", "Profile", "Status", "Game", "Moderation", "Library"]);
  });

  it("quick links navigate to their areas and meet the 44px target", async () => {
    const { router, user } = setup();
    const nav = screen.getByRole("navigation", { name: "Main menu" });
    for (const link of within(nav).getAllByRole("link")) expect(link.className).toContain("min-h-11");
    await user.click(within(nav).getByRole("link", { name: "Search" }));
    expect(router.state.location.pathname).toBe("/search");
  });
});
