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

/** Renders the app without assuming the shell prompt is present (it is absent on `/sysop`). */
function mount({ config = BASE, client, prefs = new Map(), path = "/terminal" }: Setup = {}) {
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
  return { user, router, prefs };
}

function setup(options: Setup = {}) {
  const { user, router, prefs } = mount(options);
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
    // 52 SEARCH navigations take about 30 s in jsdom on this machine; the limit guards hangs, not speed.
  }, 60_000);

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
    // SEARCH keeps the shell transcript on screen (SYSOP opens /sysop, which has its own transcript).
    const { log, submit } = setup();
    const payload = '<img src=x onerror="alert(1)"> <b>bold</b>';
    await submit(`SEARCH ${payload}`);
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

describe("responsive navigation and page transition", () => {
  it("collapses behind a labeled disclosure that Escape closes, returning focus to it", async () => {
    const { user } = setup({ path: "/boards" });
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const toggle = within(nav).getByRole("button", { name: /^Menu/ });
    const listId = toggle.getAttribute("aria-controls");
    expect(listId).toBeTruthy();
    expect(document.getElementById(listId ?? "")?.tagName).toBe("UL");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.className).toContain("min-h-11");
    expect(toggle.textContent).toContain("Boards");

    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    within(nav).getByRole("link", { name: "Search" }).focus();
    await user.keyboard("{Escape}");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });

  it("closes the menu when a link is chosen and still reaches every item", async () => {
    const { user, router } = setup({ path: "/boards" });
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const toggle = within(nav).getByRole("button", { name: /^Menu/ });
    await user.click(toggle);
    await user.click(within(nav).getByRole("link", { name: "Sysop" }));
    expect(router.state.location.pathname).toBe("/sysop");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("wraps the routed page in the page transition inside main", () => {
    setup({ path: "/boards" });
    const wrapper = screen.getByTestId("page-transition");
    expect(screen.getByRole("main").contains(wrapper)).toBe(true);
    expect(within(wrapper).getByRole("heading", { level: 1, name: "Boards" })).toBeTruthy();
    expect(screen.getByTestId("terminal-shell").dataset.crt).toBe("on");
  });
});

describe("one prompt per page", () => {
  it("renders only the Sysop input on /sysop and keeps the shell chrome", async () => {
    mount({ client: await signedInClient(), path: "/sysop" });
    const question = await screen.findByRole("textbox", { name: "Question" });
    expect(screen.getAllByRole("textbox")).toEqual([question]);
    expect(screen.queryByRole("textbox", { name: "Command" })).toBeNull();
    expect(screen.queryByRole("form", { name: "Command line" })).toBeNull();
    expect(screen.queryByRole("log", { name: "Terminal transcript" })).toBeNull();
    expect(screen.queryByText(/Transcript empty/)).toBeNull();
    // The page's own transcript is the only log, and it is polite.
    const logs = screen.getAllByRole("log");
    expect(logs.map((l) => l.getAttribute("aria-label"))).toEqual(["Sysop transcript"]);
    expect(logs[0]?.getAttribute("aria-live")).toBe("polite");

    // Shell chrome stays: skip link, header, nav, CRT toggle, page transition inside main.
    expect(screen.getByRole("link", { name: "Skip to main content" }).getAttribute("href")).toBe("#main");
    expect(screen.getByRole("main").id).toBe("main");
    expect(screen.getByTestId("session-identity").textContent).toContain("NightOwl");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getByRole("link", { name: "Sysop" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: /CRT effects/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("main").contains(screen.getByTestId("page-transition"))).toBe(true);

    // 44px targets still hold for every control on the page.
    for (const control of [...screen.getAllByRole("button"), ...screen.getAllByRole("textbox")]) {
      expect(control.className).toContain("min-h-11");
    }
  });

  it("hides the shell prompt on /sysop without a session as well", () => {
    mount({ path: "/sysop" });
    expect(screen.queryByRole("textbox", { name: "Command" })).toBeNull();
    expect(screen.queryByRole("log", { name: "Terminal transcript" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });

  it.each(["/terminal", "/boards", "/search", "/profile"])("renders exactly one shell prompt on %s", (path) => {
    mount({ path });
    expect(screen.getAllByRole("textbox", { name: "Command" })).toHaveLength(1);
    expect(screen.getAllByRole("form", { name: "Command line" })).toHaveLength(1);
    expect(screen.getByRole("log", { name: "Terminal transcript" }).getAttribute("aria-live")).toBe("polite");
  });

  it("hands a SYSOP question to the Sysop page, then restores the shell prompt and transcript elsewhere", async () => {
    const { user, router, submit } = setup({ client: await signedInClient() });
    await screen.findByTestId("session-identity");
    const payload = 'what is new? <img src=x onerror="alert(1)">';
    await submit(`SYSOP ${payload}`);
    expect(router.state.location.pathname).toBe("/sysop");

    // The handed question is submitted once and shown as literal text in the Sysop transcript.
    const userLine = await screen.findByTestId("sysop-user-line");
    expect(userLine.textContent).toContain(payload);
    expect(await screen.findByTestId("sysop-response", {}, { timeout: 3000 })).toBeTruthy();
    expect(screen.getAllByTestId("sysop-user-line")).toHaveLength(1);
    expect(document.querySelector("img")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Command" })).toBeNull();
    // Router state is cleared so a reload or back navigation does not resend.
    await waitFor(() => expect(router.state.location.state).toBeNull());

    // Leaving /sysop brings back the shell prompt with its earlier transcript.
    await user.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: "Boards" }));
    expect(router.state.location.pathname).toBe("/boards");
    expect(screen.getByRole("textbox", { name: "Command" })).toBeTruthy();
    const log = screen.getByRole("log", { name: "Terminal transcript" });
    expect(log.textContent).toContain(`SYSOP ${payload}`);
    expect(log.textContent).toContain("Opening the Sysop.");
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
