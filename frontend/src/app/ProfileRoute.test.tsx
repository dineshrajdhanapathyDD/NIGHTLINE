// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiClient } from "../lib/api/client";
import { createLocalApiClient } from "../lib/local/client";
import { createMemoryStorage } from "../lib/local/repository";
import { FeatureProvider } from "../lib/state/feature";
import { SessionProvider } from "../lib/state/session";
import { TerminalProvider } from "../lib/state/terminal";
import type { AppConfig } from "./config";
import { entryMode } from "./ProfileRoute";
import { buildRoutes } from "./routes";

const BASE: AppConfig = {
  apiBaseUrl: null,
  localMode: true,
  moderationEnabled: false,
  statusEnabled: false,
  gameEnabled: false,
  fileLibraryEnabled: false,
  demoEnabled: false,
};

const memoryPrefs = { getItem: () => null, setItem: () => {} };

function setup(client: ApiClient) {
  const router = createMemoryRouter(buildRoutes(BASE), { initialEntries: ["/profile"] });
  render(
    <FeatureProvider config={BASE} client={client}>
      <SessionProvider>
        <TerminalProvider storage={memoryPrefs}>
          <RouterProvider router={router} />
        </TerminalProvider>
      </SessionProvider>
    </FeatureProvider>,
  );
  return { router, user: userEvent.setup() };
}

afterEach(cleanup);

describe("ProfileRoute", () => {
  it("restores the session and shows handle, role, and expiry", async () => {
    const client = createLocalApiClient({ storage: createMemoryStorage() });
    const { session } = await client.createSession({ handle: "NightOwl", accountType: "guest" });
    setup(client);
    const details = await screen.findByTestId("profile-details");
    expect(details.textContent).toContain("NightOwl");
    expect(details.textContent).toContain("guest");
    expect(details.querySelector("time")?.getAttribute("datetime")).toBe(session.expiresAt);
    expect(details.textContent).toContain("UTC");
    expect(details.textContent).toContain("Guest handle");
  });

  it("derives the entry mode from the server role only", () => {
    expect(entryMode("guest")).toBe("Guest handle");
    expect(entryMode("member")).toBe("Demo account");
    expect(entryMode("moderator")).toBe("Demo account");
  });

  it("logs out, clears the session, and returns to the connection screen", async () => {
    const client = createLocalApiClient({ storage: createMemoryStorage() });
    await client.createSession({ handle: "NightOwl", accountType: "guest" });
    const { router, user } = setup(client);
    await user.click(await screen.findByRole("button", { name: "Log out of NIGHTLINE" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
    expect(screen.queryByTestId("session-identity")).toBeNull();
    await expect(client.getCurrentSession()).rejects.toMatchObject({ status: 401 });
    expect(await screen.findByRole("heading", { level: 1, name: "NIGHTLINE BBS" })).toBeTruthy();
  });

  it("offers guest entry when no session is active", async () => {
    setup(createLocalApiClient({ storage: createMemoryStorage() }));
    expect((await screen.findByRole("link", { name: "Enter as a guest" })).getAttribute("href")).toBe("/enter");
  });
});
