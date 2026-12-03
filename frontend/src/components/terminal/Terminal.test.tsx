// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../app/config";
import { buildRoutes } from "../../app/routes";
import type { ApiClient } from "../../lib/api/client";
import { COMMAND_HELP } from "../../lib/commands/model";
import { createLocalApiClient } from "../../lib/local/client";
import { createMemoryStorage } from "../../lib/local/repository";
import { FeatureProvider, navigationItems } from "../../lib/state/feature";
import { SessionProvider } from "../../lib/state/session";
import { CRT_PREFERENCE_KEY, HISTORY_LIMIT, TerminalProvider } from "../../lib/state/terminal";

const BASE: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
  demoEnabled: false,
};

interface Setup {
  config?: AppConfig;
  client?: ApiClient;
  prefs?: Map<string, string>;
  path?: string;
}

function setup({ config = BASE, client, prefs = new Map(), path = "/terminal" }: Setup = {}) {
  const api = client ?? createLocalApiClient({ storage: createMemoryStorage() });
  const router = createMemoryRouter(buildRoutes(config), { initialEntries: [path] });
  const storage = { getItem: (k: string) => prefs.get(k) ?? null, setItem: (k: string, v: string) => void prefs.set(k, v) };
  const user = userEvent.setup();
  render(
    <FeatureProvider config={config} client={api}>
      <SessionProvider>
        <TerminalProvider storage={storage}>
          <RouterProvider router={router} />
        </TerminalProvider>
      </SessionProvider>
    </FeatureProvider>,
  );
  const input = screen.getByRole("textbox", { name: "Command" });
  const log = screen.getByRole("log", { name: "Terminal transcript" });
  async function submit(text: string) {
    await user.clear(input);
    if (text !== "") await user.type(input, text.replace(/[{[]/g, (c) => c + c));
    await user.keyboard("{Enter}");
  }
  return { user, router, input: input as HTMLInputElement, log, submit, prefs };
}

async function signedInClient(): Promise<ApiClient> {
  const api = createLocalApiClient({ storage: createMemoryStorage() });
  await api.createSession({ handle: "NightOwl", accountType: "guest" });
  return api;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("terminal prompt", () => {
  it("has a labeled, described input and a polite transcript log", () => {
    const { input, log } = setup();
    expect(input).toHaveProperty("id", "command-input");
    expect(input.getAttribute("aria-describedby")).toContain("command-hint");
    expect(document.getElementById("command-hint")?.textContent).toMatch(/Up and Down recall/);
    expect(log.getAttribute("aria-live")).toBe("polite");
  });

  it("recalls the 50 most recent commands with up/down without executing them", async () => {
    const { user, input, log, submit } = setup();
    const total = HISTORY_LIMIT + 2;
    for (let i = 1; i <= total; i += 1) await submit(`SEARCH k${String(i).padStart(2, "0")}`);
    const entriesBefore = within(log).getAllByRole("listitem").length;

    await user.keyboard("{ArrowUp}");
    expect(input.value).toBe(`SEARCH k${total}`);
    for (let i = 1; i < HISTORY_LIMIT; i += 1) await user.keyboard("{ArrowUp}");
    expect(input.value).toBe("SEARCH k03");
    await user.keyboard("{ArrowUp}");
    expect(input.value).toBe("SEARCH k03");
    await user.keyboard("{ArrowDown}");
    expect(input.value).toBe("SEARCH k04");

    // Recall alone never executes: the transcript is unchanged.
    expect(within(log).getAllByRole("listitem")).toHaveLength(entriesBefore);
    for (let i = 0; i < HISTORY_LIMIT; i += 1) await user.keyboard("{ArrowDown}");
    expect(input.value).toBe("");
  }, 30_000);

  it("preserves invalid input and shows the syntax and closest suggestion", async () => {
    const { input, log, submit } = setup();
    await submit("REDA TECH_TALK");
    expect(input.value).toBe("REDA TECH_TALK");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain("command-error");
    expect(document.getElementById("command-error")?.textContent).toContain("Did you mean: READ TECH_TALK");
    expect(within(log).getByText("Did you mean: READ TECH_TALK")).toBeTruthy();
  });

  it("keeps focus on the input after a command result is announced", async () => {
    const { input, log, submit } = setup();
    await submit("HELP");
    expect(document.activeElement).toBe(input);
    expect(within(log).getByText("HELP", { selector: "dt" })).toBeTruthy();
  });
});

describe("command execution", () => {
  it("renders HELP from COMMAND_HELP with availability", async () => {
    const { log, submit } = setup();
    await submit("help");
    for (const help of COMMAND_HELP) {
      expect(within(log).getByText(help.syntax, { selector: "dt" })).toBeTruthy();
    }
    expect(log.textContent).toContain("Not enabled on this node.");
  });

  it("CLEAR clears only the transcript and keeps history and session", async () => {
    const { user, input, log, submit } = setup({ client: await signedInClient() });
    await screen.findByTestId("session-identity");
    await submit("BOARDS");
    await submit("CLEAR");
    expect(within(log).queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.getByTestId("session-identity").textContent).toContain("NightOwl");
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(input.value).toBe("BOARDS");
  });

  it("renders markup in user input as literal text", async () => {
    const { log, submit } = setup();
    const payload = '<img src=x onerror="alert(1)"> <b>bold</b>';
    await submit(`SYSOP ${payload}`);
    expect(log.textContent).toContain(payload);
    expect(document.querySelector("img")).toBeNull();
    expect(log.querySelector("b")).toBeNull();
  });

  it.each([
    ["BOARDS", "/boards", ""],
    ["read tech_talk", "/boards/TECH_TALK", ""],
    ["POST CLOUD_LAB", "/compose/CLOUD_LAB", ""],
    ["SEARCH serverless lambda", "/search", "?q=serverless+lambda"],
    ["SYSOP what is new?", "/sysop", ""],
    ["PROFILE", "/profile", ""],
  ])("%s navigates to its route", async (command, pathname, search) => {
    const { router, submit } = setup();
    await submit(command);
    expect(router.state.location.pathname).toBe(pathname);
    expect(router.state.location.search).toBe(search);
  });

  it("routes STATUS and GAME only when enabled", async () => {
    const off = setup();
    await off.submit("STATUS");
    expect(off.router.state.location.pathname).toBe("/terminal");
    expect(off.log.textContent).toContain("STATUS is not enabled on this node.");
    cleanup();
    const on = setup({ config: { ...BASE, statusEnabled: true, gameEnabled: true } });
    await on.submit("GAME");
    expect(on.router.state.location.pathname).toBe("/game");
  });
});

describe("terminal header and shell", () => {
  it("shows the local badge and no logout without a session", async () => {
    setup();
    expect(screen.getByTestId("local-mode-badge").textContent).toBe("LOCAL MODE");
    expect(screen.queryByRole("button", { name: "Log out" })).toBeNull();
    expect(screen.getByRole("link", { name: "Enter BBS" })).toBeTruthy();
  });

  it("restores the session, shows handle/role, and logs out to the connection screen", async () => {
    const { user, router, log, submit } = setup({ client: await signedInClient() });
    expect((await screen.findByTestId("session-identity")).textContent).toContain("NightOwl [guest]");
    await submit("BOARDS");
    await user.click(screen.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(screen.queryByTestId("session-identity")).toBeNull();
    expect(within(log).queryAllByRole("listitem")).toHaveLength(0);
  });

  it("persists the CRT toggle and switches effects to static under reduced motion", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("reduce"),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const prefs = new Map<string, string>();
    const { user } = setup({ prefs });
    const surface = screen.getByTestId("terminal-window");
    expect(surface.dataset.motion).toBe("reduce");
    expect(surface.dataset.crt).toBe("on");
    const toggle = screen.getByRole("button", { name: /CRT effects/ });
    await user.click(toggle);
    expect(surface.dataset.crt).toBe("off");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(prefs.get(CRT_PREFERENCE_KEY)).toBe("off");
    cleanup();
    setup({ prefs });
    expect(screen.getByTestId("terminal-window").dataset.crt).toBe("off");
  });

  it("provides a skip link to main and 44px controls", () => {
    setup();
    const skip = screen.getByRole("link", { name: "Skip to main content" });
    expect(skip.getAttribute("href")).toBe("#main");
    expect(screen.getByRole("main").id).toBe("main");
    for (const control of [...screen.getAllByRole("button"), ...screen.getAllByRole("textbox")]) {
      expect(control.className).toContain("min-h-11");
    }
    for (const link of within(screen.getByRole("navigation", { name: "Primary" })).getAllByRole("link")) {
      expect(link.className).toContain("min-h-11");
    }
  });

  it("shows persistent navigation for P0 features only by default", () => {
    setup({ path: "/boards" });
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const labels = within(nav).getAllByRole("link").map((a) => a.textContent);
    expect(labels).toEqual(["Connect", "Terminal", "Boards", "Search", "Sysop", "Profile"]);
    expect(within(nav).getByRole("link", { name: "Boards" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("navigationItems", () => {
  it("adds P1/P2 links only when flagged, moderation only for moderators", () => {
    const all = { ...BASE, statusEnabled: true, gameEnabled: true, moderationEnabled: true, fileLibraryEnabled: true };
    const guest = navigationItems(all, "guest").map((i) => i.to);
    expect(guest).toEqual(expect.arrayContaining(["/status", "/game", "/library"]));
    expect(guest).not.toContain("/moderation");
    expect(navigationItems(all, "moderator").map((i) => i.to)).toContain("/moderation");
    expect(navigationItems(BASE, "moderator").map((i) => i.to)).not.toContain("/moderation");
  });
});
